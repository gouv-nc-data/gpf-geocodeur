import path from 'node:path'
import process from 'node:process'

export const DATA_PATH = process.env.DATA_PATH
  ? path.resolve(process.env.DATA_PATH)
  : path.resolve('./data')

// Dossier local au service, où l'index publié est copié au démarrage (cf. lib/index-sync.js)
const INDEX_LOCAL_PATH = process.env.INDEX_LOCAL_PATH
  ? path.resolve(process.env.INDEX_LOCAL_PATH)
  : null

export const CAD_DATA_PATH = path.join(DATA_PATH, 'cadastre', 'data')
export const CAD_DATA_CATEGORIES_PATH = path.join(CAD_DATA_PATH, 'categories.json')

// Index publié : dernier build valide, sur le volume partagé
export const CAD_INDEX_PATH = path.join(DATA_PATH, 'cadastre', 'index')

// Construction en cours (ETL), publiée dans CAD_INDEX_PATH seulement si succès
export const CAD_BUILD_PATH = path.join(DATA_PATH, 'cadastre', 'build')
export const CAD_BUILD_MDB_BASE_PATH = path.join(CAD_BUILD_PATH, 'cadastre')
export const CAD_BUILD_CATEGORIES_PATH = path.join(CAD_BUILD_PATH, 'categories.json')

// Fichiers qui composent un index complet (vérifiés et listés dans le manifest)
export const CAD_INDEX_FILES = ['cadastre.mdb', 'cadastre.rtree', 'dump.rdb', 'categories.json']

// Index lu par le service : copie locale si INDEX_LOCAL_PATH est défini
export const CAD_RUNTIME_PATH = INDEX_LOCAL_PATH ? path.join(INDEX_LOCAL_PATH, 'cadastre') : CAD_INDEX_PATH
export const CAD_RUNTIME_MDB_PATH = path.join(CAD_RUNTIME_PATH, 'cadastre.mdb')
export const CAD_RUNTIME_RTREE_PATH = path.join(CAD_RUNTIME_PATH, 'cadastre.rtree')
export const CAD_RUNTIME_CATEGORIES_PATH = path.join(CAD_RUNTIME_PATH, 'categories.json')
