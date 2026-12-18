# Construction, publication et chargement des index

Ce document décrit comment les index (`address`, `poi`, `cadastre`) passent de l'ETL aux sous-API sans jamais exposer un index incomplet (tâche T1.1).

Principe en une phrase : **l'ETL construit à côté, ne publie que si tout est valide, et chaque sous-API travaille sur sa propre copie locale vérifiée.**

Code concerné :

| Fichier | Rôle |
| --- | --- |
| `lib/index-release.js` | Préparation de `build/`, validation, écriture du manifest, publication dans `index/` |
| `lib/index-sync.js` | Copie vérifiée de `index/` vers le dossier local d'une sous-API |
| `indexes/<type>/util/paths.js` | Chemins `*_BUILD_*` (ETL), `*_INDEX_PATH` (publié) et `*_RUNTIME_*` (lu par la sous-API) |
| `indexes/<type>/scripts/build-index/index.js` | Construction dans `build/` puis appel à `releaseIndex()` |
| `indexes/<type>/service/index.js` | Appel à `syncIndex()` avant d'ouvrir l'index |

## Vue d'ensemble

```mermaid
flowchart LR
    subgraph SRC["Sources"]
        BAN["BAN<br/>(adresses)"]
        ARC["ArcGIS<br/>(BDLOC, cadastre)"]
        GNC["data.gouv.nc<br/>(SERAIL)"]
    end

    subgraph ETL["ETL — CronJob / profil build"]
        PY["nc_build_all/index.py<br/>→ ndjson"]
        BI["build-index<br/>(Node + addok + redis)"]
        VAL{"Validation"}
    end

    subgraph VOL["Volume partagé /data (Longhorn RWX)"]
        DATA["{type}/data<br/>sources ndjson"]
        BUILD["{type}/build<br/>construction en cours"]
        INDEX["{type}/index<br/>dernier index valide<br/>+ manifest.json"]
    end

    subgraph POD["Pod sous-API (×3)"]
        SYNC["syncIndex()<br/>copie + SHA-256"]
        LOCAL["INDEX_LOCAL_PATH/{type}<br/>(emptyDir)"]
        SVC["Service<br/>LMDB + R-tree + redis/addok"]
    end

    SRC --> PY --> DATA --> BI --> BUILD --> VAL
    VAL -- "OK : manifest + double renommage" --> INDEX
    VAL -- "KO : exit 1" --> KEEP["index/ intact<br/>build/ conservé"]
    INDEX -- "lecture seule" --> SYNC --> LOCAL --> SVC
```

Seuls deux acteurs touchent au volume partagé :

- l'**ETL** est le seul à écrire, et n'écrit jamais directement dans `index/` ;
- les **sous-API** ne font que lire `index/`, et le volume peut leur être monté en lecture seule (`:ro`).

## Arborescence

```text
/data                                  volume partagé (DATA_PATH)
└── poi
    ├── data/                          sources produites par l'ETL Python
    │   ├── poi.ndjson
    │   └── categories.json
    ├── build/                         construction en cours (vidée au début de chaque build)
    └── index/                         dernier index valide — seul dossier lu par les sous-API
        ├── poi.mdb                    LMDB (objets)
        ├── poi.rtree                  R-tree Flatbush (reverse)
        ├── dump.rdb                   base Redis d'addok (recherche texte)
        ├── categories.json
        └── manifest.json              écrit en dernier : atteste que l'index est complet

/var/lib/localisation                  dossier local au pod (INDEX_LOCAL_PATH)
└── poi/                               copie vérifiée de /data/poi/index, ouverte par le service
```

Pendant une publication, on peut aussi voir passer `index.old/` (côté volume) et `poi.tmp-<pid>/` (côté local). Ces dossiers sont temporaires et supprimés automatiquement.

## 1. Construction et publication (ETL)

```mermaid
sequenceDiagram
    autonumber
    participant S as build-index
    participant B as {type}/build
    participant I as {type}/index

    S->>B: prepareBuildDir() : rm -rf puis mkdir
    S->>B: createIndexer() → .mdb, .rtree
    S->>B: createImporter() → dump.rdb (addok)
    S->>B: copie categories.json (poi, cadastre)
    S->>S: indexer.finish(), addokImporter.finish()

    S->>I: readManifest() : nombre d'objets publié
    S->>S: validateBuild()

    alt build invalide ou erreur à n'importe quelle étape
        S-->>S: log de l'erreur, exit 1
        Note over I: index/ intact
        Note over B: build/ conservé pour analyse
    else build valide
        S->>B: writeManifest() : version, tailles, SHA-256
        S->>I: rm -rf index.old
        S->>I: rename index → index.old
        S->>I: rename build → index
        S->>I: rm -rf index.old
        Note over I: nouvel index publié
    end
```

### Validation

Un build n'est publié que si :

1. **tous les fichiers attendus** sont présents et non vides :

    | Index | Fichiers |
    | --- | --- |
    | `address` | `address.mdb`, `address.rtree`, `dump.rdb` |
    | `poi` | `poi.mdb`, `poi.rtree`, `dump.rdb`, `categories.json` |
    | `cadastre` | `cadastre.mdb`, `cadastre.rtree`, `dump.rdb`, `categories.json` |

2. **au moins un objet** a été indexé ;
3. le nombre d'objets n'est **pas inférieur à `INDEX_MIN_FEATURES_RATIO`** (80 % par défaut) de celui de l'index publié.

Le contrôle 3 rattrape les sources tronquées sans erreur, par exemple une pagination ArcGIS interrompue ou une couche revenue vide. Si une baisse est légitime (nettoyage des données sources), relancer le build avec `INDEX_FORCE_RELEASE=1`.

### Manifest

```json
{
  "schemaVersion": 1,
  "type": "poi",
  "version": "2026-12-14T21:05:12.345Z-42",
  "builtAt": "2026-12-14T21:05:12.345Z",
  "featuresCount": 18234,
  "files": {
    "poi.mdb": {"size": 7340032, "sha256": "3f1c…"},
    "poi.rtree": {"size": 291848, "sha256": "a07e…"},
    "dump.rdb": {"size": 2412544, "sha256": "9bd2…"},
    "categories.json": {"size": 4211, "sha256": "e51a…"}
  }
}
```

- `version` identifie un build de façon unique : c'est elle que les sous-API comparent.
- Le manifest est écrit **après** tous les autres fichiers : un dossier sans manifest est incomplet par définition.

### Publication par double renommage

Un `rename()` dans un même volume est quasi instantané et ne copie aucune donnée. `index/` n'est absent que pendant l'intervalle entre les deux renommages, soit quelques millisecondes. Les sous-API qui démarrent à ce moment-là réessaient (voir plus bas).

## 2. Chargement par les sous-API

```mermaid
flowchart TD
    START([Démarrage du service]) --> LOC{INDEX_LOCAL_PATH<br/>défini ?}
    LOC -- non --> DIRECT["Lecture directe de<br/>/data/{type}/index"]
    LOC -- oui --> MAN{"manifest publié<br/>présent ?"}
    MAN -- non --> RETRY
    MAN -- oui --> SAME{"même version<br/>en local ?"}
    SAME -- oui --> OPEN
    SAME -- non --> COPY["Copie vers {type}.tmp-{pid}<br/>(fichiers du manifest uniquement)"]
    COPY --> HASH{"taille + SHA-256<br/>conformes ?"}
    HASH -- non --> RETRY
    HASH -- oui --> AGAIN{"manifest publié<br/>inchangé ?"}
    AGAIN -- non --> RETRY
    AGAIN -- oui --> SWAP["Copie du manifest<br/>rename tmp → {type}"]
    SWAP --> OPEN["Ouverture LMDB, R-tree,<br/>redis/addok depuis le dossier local"]
    DIRECT --> OPEN
    RETRY{"tentatives<br/>restantes ?"} -- "oui : attente<br/>INDEX_SYNC_RETRY_DELAY" --> MAN
    RETRY -- non --> FAIL([Arrêt du service en erreur])
    OPEN --> READY([Service prêt])
```

Points clés :

- **la copie locale n'est jamais partielle** : elle est faite dans un dossier temporaire et ne prend sa place qu'une fois entièrement vérifiée ;
- **un build publié pendant la copie** est détecté (empreinte différente ou changement de version), et la copie est recommencée ;
- **au redémarrage d'un conteneur**, si le dossier local a survécu (`emptyDir` conservé) et que la version n'a pas changé, il n'y a pas de recopie ;
- **sans `INDEX_LOCAL_PATH`**, le comportement est celui d'avant : le service ouvre directement `/data/<type>/index`. C'est pratique en développement, mais déconseillé en production.

### Pourquoi une copie locale ?

| Problème si le service lit le volume partagé | Résolu par la copie locale |
| --- | --- |
| LMDB n'est pas fiable sur NFS, et Longhorn RWX passe par NFS | LMDB est ouvert sur le disque local du pod |
| `redis-server` écrit dans son dossier (`--dir`) et LMDB crée un `.mdb-lock` : impossible sur un montage en lecture seule | Ces écritures ont lieu dans le dossier local |
| Un build qui publie pendant que le service tourne pourrait toucher des fichiers ouverts | Le service n'a jamais de fichier ouvert sur le volume |

Le coût est faible : les trois index pèsent environ 115 Mo au total, et la copie prend quelques secondes par pod.

## Comportement en cas de problème

| Situation | Résultat |
| --- | --- |
| Source indisponible (BAN, ArcGIS, data.gouv.nc) | Build en erreur, `index/` intact, services inchangés |
| Erreur pendant la construction (addok, redis, LMDB) | Build en erreur, `index/` intact, `build/` conservé pour analyse |
| Source tronquée (moins de 80 % des objets) | Publication refusée, `index/` intact. Relancer avec `INDEX_FORCE_RELEASE=1` si c'est normal |
| Service démarré pendant une publication | Nouvelle tentative, puis chargement du nouvel index |
| Aucun index publié (premier déploiement) | Le service réessaie `INDEX_SYNC_RETRIES` fois puis s'arrête en erreur. L'orchestrateur le relance |
| Index construit avant ce mécanisme (sans manifest) | Traité comme « aucun index publié » : lancer un premier build |

## Déploiement

### docker compose

```yaml
  poi:
    command: bash -c "yarn poi:start"
    environment:
      INDEX_LOCAL_PATH: /var/lib/localisation
    volumes:
      - ./data:/data:ro
```

Le service de build (`builddata`) garde un accès en écriture à `/data`.

### Kubernetes (cible)

```mermaid
flowchart LR
    subgraph K8S["Cluster Kubernetes"]
        CJ["CronJob ETL"]
        PVC[("PVC Longhorn RWX<br/>/data")]
        subgraph P1["Pod address"]
            E1[("emptyDir<br/>/var/lib/localisation")]
        end
        subgraph P2["Pod poi"]
            E2[("emptyDir")]
        end
        subgraph P3["Pod cadastre"]
            E3[("emptyDir")]
        end
    end

    CJ -- "lecture / écriture" --> PVC
    PVC -- "readOnly: true" --> P1
    PVC -- "readOnly: true" --> P2
    PVC -- "readOnly: true" --> P3
```

- Le CronJob ETL monte le PVC en écriture ; les trois Deployments de sous-API le montent avec `readOnly: true`.
- Chaque pod a un `emptyDir` pour `INDEX_LOCAL_PATH`. Prévoir un `sizeLimit` d'au moins 2 fois la taille de l'index, car l'ancienne copie et la nouvelle coexistent brièvement.
- Le démarrage dépend de la copie : régler la `startupProbe` en conséquence (quelques secondes suffisent normalement, plus `INDEX_SYNC_RETRIES` × `INDEX_SYNC_RETRY_DELAY` dans le pire cas).

## Variables d'environnement

| Variable | Côté | Description | Défaut |
| --- | --- | --- | --- |
| `DATA_PATH` | ETL + sous-API | Volume partagé | `./data` (`/data` dans l'image) |
| `INDEX_MIN_FEATURES_RATIO` | ETL | Seuil de baisse du nombre d'objets toléré avant refus de publication | `0.8` |
| `INDEX_FORCE_RELEASE` | ETL | `1` pour publier malgré une baisse jugée normale | |
| `INDEX_LOCAL_PATH` | sous-API | Dossier local de copie. Sans valeur : lecture directe de `index/` | |
| `INDEX_SYNC_RETRIES` | sous-API | Nombre de nouvelles tentatives de copie | `10` |
| `INDEX_SYNC_RETRY_DELAY` | sous-API | Délai entre deux tentatives (ms) | `3000` |

## Limites et suites

- **Pas de retour arrière automatique** : `index.old/` est supprimé dès la publication. Pour revenir à une version précédente, il faut relancer un build sur des sources antérieures.
- **Pas de rechargement à chaud** : une sous-API ne charge un nouvel index qu'à son démarrage. Le champ `version` du manifest sert de base au rechargement automatique prévu en T1.6 (surveiller `index/manifest.json` et relancer `syncIndex()` quand la version change).
