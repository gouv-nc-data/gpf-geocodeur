# Image multi-cibles (T1.4) :
#   docker build --target api   -t geocodeur-api .    → API publique + worker batch (Node seul)
#   docker build --target index -t geocodeur-index .  → sous-API address / poi / cadastre (Node + addok + redis-server)
#   docker build --target etl   -t geocodeur-etl .    → construction des index (index + pandas, openpyxl, requests)
# Sans --target, c'est la dernière cible (etl) qui est construite : elle contient tout
# ce qu'il faut pour lancer n'importe quel service, comme l'ancienne image unique.

ARG PYTHON_IMAGE=python:3.10-slim
ARG NODE_IMAGE=node:20-slim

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

# Base de compilation (modules natifs, wheels)
FROM python-node AS build-base
WORKDIR /app
RUN apt-get update \
  && apt-get install -y --no-install-recommends build-essential \
  && rm -rf /var/lib/apt/lists/*

# node_modules de production pour les images index et etl.
# gdal-async (≈ 250 Mo) ne sert qu'aux chaînes BD TOPO et parcel, inutilisées en NC.
FROM build-base AS node-deps
COPY package.json yarn.lock ./
RUN yarn install --prod --frozen-lockfile \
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
RUN yarn install --prod --frozen-lockfile \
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
  PATH=/opt/venv/bin:$PATH
COPY --from=redis /usr/local/bin/redis-server /usr/local/bin/redis-server
COPY --from=node-deps /app/node_modules ./node_modules
COPY --from=python-index /opt/venv /opt/venv
COPY . .
EXPOSE 3000

# ---------------------------------------------------------------------------
# Cible etl : téléchargement des sources et construction des index (cible par défaut)
# ---------------------------------------------------------------------------
FROM index AS etl
COPY --from=python-etl /opt/venv /opt/venv
CMD ["python", "/app/indexes/nc_build_all/index.py"]
