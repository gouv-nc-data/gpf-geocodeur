# Image multi-cibles (T1.4) :
#   docker build --target api   -t geocodeur-api .    → API publique + worker batch (Node seul)
#   docker build --target index -t geocodeur-index .  → sous-API address / poi / cadastre (Node + addok + redis-server)
#   docker build --target etl   -t geocodeur-etl .    → construction des index (index + pandas, openpyxl, requests)
# Sans --target, c'est la dernière cible (etl) qui est construite : elle contient tout
# ce qu'il faut pour lancer n'importe quel service, comme l'ancienne image unique.
#
# Les 3 images tournent avec un utilisateur non privilégié (T1.5), uid/gid APP_UID/APP_GID
# (1000 par défaut, l'utilisateur « node » des images Node). Le code (/app) reste à root,
# en lecture seule ; seuls /data (volume) et /var/lib/localisation (INDEX_LOCAL_PATH)
# appartiennent à l'utilisateur. Le volume monté sur /data doit lui être accessible
# en écriture (chown 1000:1000 sur l'hôte, ou fsGroup sous Kubernetes).

ARG PYTHON_IMAGE=python:3.10-slim
ARG NODE_IMAGE=node:24-slim
ARG APP_UID=1000
ARG APP_GID=1000

# ---------------------------------------------------------------------------
# Étapes de construction (non publiées)
# ---------------------------------------------------------------------------

# Runtime Node (binaire, npm, yarn) copié dans la base Python
FROM ${NODE_IMAGE} AS node-runtime

# Base Python + Node, commune aux images index et etl.
# Plus légère que nikolaik/python-nodejs, qui embarque poetry, pipenv… (≈ 250 Mo)
FROM ${PYTHON_IMAGE} AS python-node
COPY --from=node-runtime /usr/local/bin/node /usr/local/bin/node
COPY --from=node-runtime /usr/local/lib/node_modules /usr/local/lib/node_modules
COPY --from=node-runtime /opt /opt
RUN ln -s ../lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm \
  && ln -s ../lib/node_modules/npm/bin/npx-cli.js /usr/local/bin/npx \
  && ln -s /opt/yarn-v*/bin/yarn /usr/local/bin/yarn \
  && node --version && yarn --version
# python:slim est livrée sans .pyc pour la bibliothèque standard, et les services ne peuvent
# pas les écrire (utilisateur non privilégié, PYTHONDONTWRITEBYTECODE) : sans cette étape,
# chaque processus addok les recompile à chaque démarrage (≈ 3 fois plus de CPU).
RUN python -m compileall -q "$(python -c 'import sysconfig; print(sysconfig.get_path("stdlib"))')"
# Utilisateur d'exécution (même uid que « node » dans l'image api)
ARG APP_UID
ARG APP_GID
RUN groupadd --gid ${APP_GID} geocodeur \
  && useradd --uid ${APP_UID} --gid ${APP_GID} --create-home --shell /bin/bash geocodeur

# Base de compilation (modules natifs, wheels)
FROM python-node AS build-base
WORKDIR /app
RUN apt-get update \
  && apt-get install -y --no-install-recommends build-essential \
  && rm -rf /var/lib/apt/lists/*

# node_modules de production pour les images index et etl.
# --ignore-scripts : seuls gdal-async, lmdb et msgpackr-extract ont un script
# d'installation. lmdb et msgpackr-extract chargent leurs binaires N-API précompilés
# (paquets @lmdb/*, @msgpackr-extract/*) sans ce script ; gdal-async (≈ 250 Mo, sans
# binaire précompilé pour les Node récents, donc recompilé depuis les sources) ne sert qu'aux
# chaînes BD TOPO et parcel, inutilisées en NC, et est supprimé.
# Ne pas utiliser --ignore-optional : il retirerait aussi ces binaires précompilés.
FROM build-base AS node-deps
COPY package.json yarn.lock ./
RUN yarn install --prod --frozen-lockfile --ignore-scripts \
  && rm -rf node_modules/gdal-async \
  && yarn cache clean

# Environnement Python des services d'index : addok seul
FROM build-base AS python-index
COPY requirements-index.txt ./
RUN python -m venv /opt/venv \
  && /opt/venv/bin/pip install --no-cache-dir -r requirements-index.txt

# Environnement Python de l'ETL : addok + traitement des sources
FROM python-index AS python-etl
COPY requirements-etl.txt ./
RUN /opt/venv/bin/pip install --no-cache-dir -r requirements-etl.txt

# Binaire redis-server, utilisé par addok (build et services d'index)
FROM redis:7.0 AS redis

# node_modules de production pour l'image api, installés sur la même base
# (même glibc) que l'image finale
FROM ${NODE_IMAGE} AS api-node-deps
WORKDIR /app
COPY package.json yarn.lock ./
RUN yarn install --prod --frozen-lockfile --ignore-scripts \
  && rm -rf node_modules/gdal-async \
  && yarn cache clean

# ---------------------------------------------------------------------------
# Cible api : API publique (yarn api:start) et worker batch (yarn worker:start)
# ---------------------------------------------------------------------------
FROM ${NODE_IMAGE} AS api
WORKDIR /app
ENV NODE_ENV=production \
  TMP_PATH=/tmp \
  DATA_PATH=/data \
  PORT=3000
COPY --from=api-node-deps /app/node_modules ./node_modules
COPY . .
ARG APP_UID
ARG APP_GID
# /app/uploads : fichiers CSV reçus par /search/csv et /reverse/csv (multer, chemin
# fixé à ./uploads dans api/router.js)
RUN mkdir -p /data /app/uploads && chown ${APP_UID}:${APP_GID} /data /app/uploads
USER ${APP_UID}:${APP_GID}
EXPOSE 3000
CMD ["node", "api"]

# ---------------------------------------------------------------------------
# Cible index : sous-API address / poi / cadastre
# Lancer avec : yarn address:start | yarn poi:start | yarn cadastre:start
# ---------------------------------------------------------------------------
FROM python-node AS index
WORKDIR /app
ENV NODE_ENV=production \
  TMP_PATH=/tmp \
  DATA_PATH=/data \
  PORT=3000 \
  PATH=/opt/venv/bin:$PATH \
  PYTHONDONTWRITEBYTECODE=1
# Nombre de processus addok par service. Sans valeur, addok-cluster en lance un par cœur
# de l'hôte, sans tenir compte de la limite CPU du conteneur : ils dépassent alors le délai
# de démarrage de 5 s (« Addok node failed to start: timeout »).
ENV ADDOK_CLUSTER_NUM_NODES=1
COPY --from=redis /usr/local/bin/redis-server /usr/local/bin/redis-server
COPY --from=node-deps /app/node_modules ./node_modules
COPY --from=python-index /opt/venv /opt/venv
COPY . .
# Dossiers accessibles en écriture à l'utilisateur :
# - /var/lib/localisation : copie locale de l'index (INDEX_LOCAL_PATH), où écrivent
#   aussi redis-server et LMDB ;
# - /app/pids : sockets des redis-server d'addok, chemin fixé à ./pids
#   (lib/addok/redis.js et addok-cluster, non configurable) ;
# - /app/uploads : pour pouvoir lancer aussi l'API depuis cette image (etl en hérite),
#   par exemple avec une image construite sans --target.
ARG APP_UID
ARG APP_GID
RUN mkdir -p /data /var/lib/localisation /app/pids /app/uploads \
  && chown ${APP_UID}:${APP_GID} /data /var/lib/localisation /app/pids /app/uploads
USER ${APP_UID}:${APP_GID}
EXPOSE 3000

# ---------------------------------------------------------------------------
# Cible etl : téléchargement des sources et construction des index (cible par défaut)
# ---------------------------------------------------------------------------
FROM index AS etl
COPY --from=python-etl /opt/venv /opt/venv
CMD ["python", "/app/indexes/nc_build_all/index.py"]
