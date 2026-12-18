import path from 'node:path'
import process from 'node:process'

export const DATA_PATH = process.env.DATA_PATH
  ? path.resolve(process.env.DATA_PATH)
  : path.resolve('./data')

// Dossier local au service, où l'index publié est copié au démarrage (cf. lib/index-sync.js)
const INDEX_LOCAL_PATH = process.env.INDEX_LOCAL_PATH
  ? path.resolve(process.env.INDEX_LOCAL_PATH)
  : null

export const POI_DATA_PATH = path.join(DATA_PATH, 'poi', 'data')
export const POI_DATA_CATEGORIES_PATH = path.join(POI_DATA_PATH, 'categories.json')

// Index publié : dernier build valide, sur le volume partagé
export const POI_INDEX_PATH = path.join(DATA_PATH, 'poi', 'index')

// Construction en cours (ETL), publiée dans POI_INDEX_PATH seulement si succès
export const POI_BUILD_PATH = path.join(DATA_PATH, 'poi', 'build')
export const POI_BUILD_MDB_BASE_PATH = path.join(POI_BUILD_PATH, 'poi')
export const POI_BUILD_CATEGORIES_PATH = path.join(POI_BUILD_PATH, 'categories.json')

// Fichiers qui composent un index complet (vérifiés et listés dans le manifest)
export const POI_INDEX_FILES = ['poi.mdb', 'poi.rtree', 'dump.rdb', 'categories.json']

// Index lu par le service : copie locale si INDEX_LOCAL_PATH est défini
export const POI_RUNTIME_PATH = INDEX_LOCAL_PATH ? path.join(INDEX_LOCAL_PATH, 'poi') : POI_INDEX_PATH
export const POI_RUNTIME_MDB_PATH = path.join(POI_RUNTIME_PATH, 'poi.mdb')
export const POI_RUNTIME_RTREE_PATH = path.join(POI_RUNTIME_PATH, 'poi.rtree')
export const POI_RUNTIME_CATEGORIES_PATH = path.join(POI_RUNTIME_PATH, 'categories.json')
