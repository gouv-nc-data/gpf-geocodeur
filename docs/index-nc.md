# Géocodeur de la géoplateforme adapté pour la NC

## Démarrage rapide (Docker)

```bash
docker compose -f docker-compose.yml --profile build up
```
Cette commande permet de lancer la génération des index de données spécifiques à la NC
- address (issues de la BAN)
- cadastre : points cadastraux (centroides des parcelles cadastrales) issus du gouvernement
- POI : positions d'interêt issues de SERAIL (Atlas et REFIL)  et de la BDLOC de la DITTT
Les données (au format ndjson) et les index seront buildés pour la NC en quelques minutes.

```bash
docker compose -f docker-compose.yml --profile api up
```
Le géocodeur sera lancé sur les données NC en quelques secondes, et sera accessible à l'adresse <http://localhost:3000>.
Il est obligatoire que les données indexées soient déjà disponibles (cf ci-dessus) pour que les API puissent se lancer


## Spécificité du build des données NC
Le build des données se fait via un script python principal indexes/nc_buil_all/index.py qui va lancer la génération des sources (fichiers ndjson au format attendu) puis les commandes yarn de génération des index.
Le `Dockerfile` produit 3 images à partir des mêmes sources (`docker build --target …`) :

| Cible | Contenu | Services |
|---|---|---|
| `api` | Node seul (`node:24-slim`) | API publique, worker batch |
| `index` | Node + addok + `redis-server` (`python:3.10-slim`) | `address`, `poi`, `cadastre` |
| `etl` (cible par défaut) | `index` + pandas, openpyxl, requests | `builddata` (construction des index) |

Version de Node : 24 LTS. Node 26 n'est pas retenu : `jsonwebtoken` (batch asynchrone, chargé au démarrage de l'API) dépend de `buffer-equal-constant-time`, qui utilise `SlowBuffer`, retiré de Node 26 ; l'API ne démarre pas.

Sans `--target`, c'est `etl` qui est construite : elle contient tout ce qu'il faut pour lancer n'importe quel service.

La CI (`.github/workflows/build-push-images.yml`) construit et publie les 3 cibles dans le même paquet `ghcr.io/gouv-nc-data/gpf-geocodeur`, distinguées par un préfixe de tag :

| Cible | Image | Services (`docker-compose-app.yaml`, `docker-compose-job.yaml`) |
|---|---|---|
| `etl` | `gpf-geocodeur:<tag>` (nom historique) | `builddata` |
| `index` | `gpf-geocodeur:index-<tag>` | `address`, `poi`, `cadastre` |
| `api` | `gpf-geocodeur:api-<tag>` | `main` |

Tags :

- push sur `main` : `latest` et le SHA complet du commit (`latest`, `index-latest`, `api-latest`, `<sha>`, `index-<sha>`, `api-<sha>`) ;
- lancement manuel du workflow sur une branche (onglet Actions, « Run workflow ») : le nom de la branche (caractères hors `A-Za-z0-9._-` remplacés par `-`) et le SHA. `latest` n'est jamais poussé depuis une branche. Pour tester une branche en qualif, faire pointer les compose sur ces tags, puis les remettre sur `latest` / `index-latest` / `api-latest` après la fusion ;
- production (`.github/workflows/build-push-prod.yml`, lancement manuel) : pose `stable`, `index-stable` et `api-stable` sur les images d'un même commit (`commit_sha` = SHA complet, ou `latest` par défaut). Les 3 images sont récupérées avant de poser le moindre tag : s'il en manque une, aucune n'est promue.

GitHub ne propose « Run workflow » que pour un workflow déjà présent avec `workflow_dispatch` sur la branche par défaut.

### Utilisateur non privilégié

Les 3 images tournent avec l'uid/gid `1000` (utilisateur `node` dans `api`, `geocodeur` dans `index` et `etl`), modifiable au build avec `--build-arg APP_UID=… --build-arg APP_GID=…`. Le code (`/app`) appartient à root et n'est pas modifiable ; seuls ces dossiers sont accessibles en écriture :

| Dossier | Image | Usage |
|---|---|---|
| `/data` (volume) | toutes | sources, index, journaux de build (ETL), fichiers du batch asynchrone (API, worker) |
| `/var/lib/localisation` | `index`, `etl` | copie locale de l'index (`INDEX_LOCAL_PATH`), avec redis-server et LMDB |
| `/app/pids` | `index`, `etl` | sockets des redis-server d'addok (chemin `./pids` fixé dans le code et dans `addok-cluster`) |
| `/app/uploads` | toutes | CSV reçus par `/search/csv` et `/reverse/csv` (chemin `./uploads` fixé dans `api/router.js`) |
| `/tmp` | toutes | fichiers temporaires (`TMP_PATH`) |

**Migration d'un volume existant** : les fichiers écrits par les anciennes images appartiennent à root, et l'ETL ne peut plus les remplacer (`PermissionError` sur `/data/logs/…`). À faire une seule fois, avant le premier lancement des nouvelles images :

```bash
sudo chown -R 1000:1000 /opt/docker_dtsi/app/localisation-update-etl/data   # serveur
docker run --rm -u 0 -v ./data:/data --entrypoint chown <image etl> -R 1000:1000 /data   # poste local (Docker Desktop)
```

Sous Kubernetes (T1.7) : `securityContext` avec `runAsNonRoot: true`, `runAsUser: 1000`, `runAsGroup: 1000` et `fsGroup: 1000`, ce qui donne les droits sur le volume sans `chown`. Avec `readOnlyRootFilesystem: true`, monter un `emptyDir` sur `/tmp`, `/var/lib/localisation`, `/app/pids` et `/app/uploads`.

La variable STORAGE_FS_DIR= /data dans les différentes services du docker compose permet de stocker/partager les données ndjson et les index.
Les chemins des index ne se configurent pas un par un : côté Node, ils dérivent tous de `DATA_PATH` (`/data` dans l'image Docker), sous la forme `<DATA_PATH>/<type>/{data,build,index}`.
C'est le service compose buildata (profile build) qui va être chargé de lancer ce build.
Chaque build écrit son propre journal horodaté (UTC) dans `$STORAGE_FS_DIR/logs/build-<AAAAMMJJTHHMMSSZ>.log`, par exemple `data/logs/build-20261214T234353Z.log`. Seuls les 30 derniers journaux sont conservés (variable `BUILD_LOGS_KEEP`, `0` pour ne rien purger).

Les addresses sont générés via les outils standards de la géoplateforme grâce aux variables d'environnement suivantes :
- DEPARTEMENTS= 988
- BAN_ADDOK_URL= https://adresse.data.gouv.fr/data/ban/adresses/latest/addok/adresses-addok-{dep}.ndjson.gz

Les points cadastraux sont générés via le script python indexes/nc_build_all/import_cadastre.py (pour générer le cadastre.ndjson) et la commande de génération des indexes standard. Cela nécessite les varaibles d'environnement suivantes :
- NC_CADASTRE_FEATURE_SERVICE_LAYER= https://services1.arcgis.com/TZcrgU6CIbqWt9Qv/arcgis/rest/services/cadastre_centroide/FeatureServer/0
La source est donc l'url de la couche du FeatureService Esri publié dans le cloud esri du gouvernement.

La récupération des couches ArcGIS (`myutils.get_geodf_from_featureservice`) pagine avec un tri sur l'identifiant et le drapeau `exceededTransferLimit`, puis compare le nombre d'entités récupérées au total annoncé par le service : une récupération incomplète fait échouer le build (l'index publié est conservé).

Les POI sont générés via le script python indexes/nc_build_all/import_POI.py (pour générer le poi.ndjson) et la commande de génération des indexes standard. Cela nécessite les varaibles d'environnement suivantes :
- BDLOC_FEATURE_SERVICE_LAYER= https://services1.arcgis.com/TZcrgU6CIbqWt9Qv/ArcGIS/rest/services/BDLOC/FeatureServer/13
  - Url de la couche des POIs de la BDLOC dans le Feature Service de l'open data du SIG du gouvernement
- BDLOC_VOIE_FEATURE_SERVICE_LAYER: https://services1.arcgis.com/TZcrgU6CIbqWt9Qv/ArcGIS/rest/services/BDLOC/FeatureServer/12
  - Url de la couche des POIs de la BDLOC dans le Feature Service de l'open data du SIG du gouvernement NC
- ATLAS_XLSX_URL: https://data.gouv.nc/api/explore/v2.1/catalog/datasets/atlas-equipements-publics-serail/exports/xlsx
  - Url de l'export xlsx de l'atlas SERAIL dans l'opendata du gouvernement NC
- REFIL_XLSX_URL= https://data.gouv.nc/api/explore/v2.1/catalog/datasets/referentiel-des-immeubles-localises-refil/exports/xlsx
  - Url de l'export xlsx du REFIL SERAIL (référentiel des immeubles) dans l'opendata du gouvernement NC
3 sources sont donc utilisées :
- l'export xlsx du REFIL (immeubles) SERAIL dans l'open data du gouvernement
- l'export xlsx de l'atlas des  équipement public SERAIL dans l'open data du gouvernement
- l'url de la couche des POI BDLOC du FeatureService Esri publié dans le cloud esri du gouvernement (pour l'open data Esri du gouv)
- l'url de la couche des centres de voie BDLOC du FeatureService Esri publié dans le cloud esri du gouvernement (pour l'open data Esri du gouv)
NB : le script python produit aussi un fichier categories.json, qui permet de fournir la liste des catégories exposée dans le getCapabilities de l'API

## Construction et publication des index

Chaque script `build-index` (address, poi, cadastre) :
1. construit l'index dans `<DATA_PATH>/<type>/build` (vidé au début de chaque build) ;
2. vérifie que les fichiers attendus sont présents et non vides, et que le nombre d'objets ne chute pas sous `INDEX_MIN_FEATURES_RATIO` (80 % par défaut) par rapport à l'index publié ;
3. écrit en dernier `manifest.json` (version, date, nombre d'objets, taille et SHA-256 de chaque fichier) ;
4. remplace `<DATA_PATH>/<type>/index` par double renommage.

En cas d'échec, le script sort en erreur, l'index publié reste intact et `build/` est conservé pour analyse. Si une baisse du nombre d'objets est normale, relancer avec `INDEX_FORCE_RELEASE=1`.

Côté sous-api, si `INDEX_LOCAL_PATH` est défini, l'index publié est copié au démarrage dans `<INDEX_LOCAL_PATH>/<type>`, vérifié contre le manifest, puis ouvert depuis ce dossier local. Le volume partagé peut alors être monté en lecture seule, et un build qui publie pendant que le service tourne ne touche pas aux fichiers ouverts. La copie n'est pas refaite si la version locale est déjà la bonne. Ce mode est nécessaire sur un volume réseau (Longhorn RWX / NFS), où LMDB n'est pas fiable.

Détails et schémas : [Publication et chargement des index](user/index-publication.md).

Un index construit avant ce mécanisme n'a pas de `manifest.json` : avec `INDEX_LOCAL_PATH`, les sous-api refusent de démarrer tant qu'un nouveau build n'a pas été publié.

# Spécificité des sous-api (adaptations à la NC)
3 sous api sont utilisées :
- address : il s'agit de la sous-api standard IGN, juste épurée de quelques paramètres non nécessaires pour la NC
- poi : il s'agit de la sous-api standard de l'IGN, adaptée avec quelques spécificités NC (notamment des catégories adaptées aux données NC)
- cadastre : il s'agit d'une nouvelle sous-api, dérivée du mécanisme de celle des POI 
  - enrichie avec les données structurées cadastrales (nic, lot,  lotissement, section)
  - ne réutilisant pas la sous-api parcel de l'IGN car celle ci est adaptée aux données cadastrales françaises extrêmement différentes et ne gère pas la recherche fulltext, indispensable dans le contexte nc.

## Licence

MIT
