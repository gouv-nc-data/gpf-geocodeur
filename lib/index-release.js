/* eslint no-await-in-loop: off */
/* Publication atomique des index construits par l'ETL (T1.1).
 *
 * Arborescence d'un index sur le volume partagé :
 *   <type>/build/  construction en cours, vidé au début de chaque build
 *   <type>/index/  dernier index valide : seul dossier lu par les services
 *
 * Un index n'est publié que si sa construction est allée au bout et qu'il passe
 * la validation. Le manifest.json, écrit en dernier, atteste qu'il est complet :
 * un dossier sans manifest est incomplet par définition.
 */
import process from 'node:process'
import path from 'node:path'
import {createHash} from 'node:crypto'
import {createReadStream} from 'node:fs'
import {mkdir, readFile, rename, rm, stat, writeFile} from 'node:fs/promises'
import {pipeline} from 'node:stream/promises'

export const MANIFEST_FILENAME = 'manifest.json'
export const MANIFEST_SCHEMA_VERSION = 1

const DEFAULT_MIN_FEATURES_RATIO = 0.8

export async function prepareBuildDir(buildPath) {
  await rm(buildPath, {recursive: true, force: true})
  await mkdir(buildPath, {recursive: true})
}

export async function computeFileInfo(filePath) {
  const hash = createHash('sha256')
  await pipeline(createReadStream(filePath), hash)
  const {size} = await stat(filePath)
  return {size, sha256: hash.digest('hex')}
}

export async function readManifest(dirPath) {
  try {
    return JSON.parse(await readFile(path.join(dirPath, MANIFEST_FILENAME), 'utf8'))
  } catch (error) {
    if (error.code === 'ENOENT') {
      return null
    }

    throw error
  }
}

export function getMinFeaturesRatio(env = process.env) {
  if (!env.INDEX_MIN_FEATURES_RATIO) {
    return DEFAULT_MIN_FEATURES_RATIO
  }

  const ratio = Number.parseFloat(env.INDEX_MIN_FEATURES_RATIO)

  if (Number.isNaN(ratio) || ratio < 0 || ratio > 1) {
    throw new Error(`INDEX_MIN_FEATURES_RATIO invalide : ${env.INDEX_MIN_FEATURES_RATIO} (attendu entre 0 et 1)`)
  }

  return ratio
}

/* Vérifie qu'un build est publiable. Lève une erreur détaillée sinon.
 * La comparaison au nombre d'objets de l'index publié rattrape une source
 * tronquée (pagination ArcGIS, couche vide) qui passerait sinon inaperçue. */
export async function validateBuild(buildPath, {files, featuresCount, previousManifest, minFeaturesRatio = DEFAULT_MIN_FEATURES_RATIO, force = false}) {
  const errors = []

  for (const file of files) {
    try {
      const {size} = await stat(path.join(buildPath, file))

      if (size === 0) {
        errors.push(`${file} est vide`)
      }
    } catch {
      errors.push(`${file} est absent`)
    }
  }

  if (!Number.isInteger(featuresCount) || featuresCount <= 0) {
    errors.push(`aucun objet indexé (${featuresCount})`)
  }

  const previousCount = previousManifest?.featuresCount

  if (!force && previousCount && featuresCount > 0 && featuresCount < previousCount * minFeaturesRatio) {
    errors.push(`${featuresCount} objets contre ${previousCount} dans l'index publié (seuil : ${Math.round(minFeaturesRatio * 100)} %). Si cette baisse est normale, relancer avec INDEX_FORCE_RELEASE=1`)
  }

  if (errors.length > 0) {
    throw new Error(`Build invalide : ${errors.join(' ; ')}`)
  }
}

export async function writeManifest(buildPath, {type, files, featuresCount, now = new Date()}) {
  const filesInfo = {}

  for (const file of files) {
    filesInfo[file] = await computeFileInfo(path.join(buildPath, file))
  }

  const manifest = {
    schemaVersion: MANIFEST_SCHEMA_VERSION,
    type,
    // Identifiant unique du build : c'est lui que comparent les services
    version: `${now.toISOString()}-${process.pid}`,
    builtAt: now.toISOString(),
    featuresCount,
    files: filesInfo
  }

  await writeFile(path.join(buildPath, MANIFEST_FILENAME), JSON.stringify(manifest, null, 2))
  return manifest
}

/* Remplace index/ par build/ par double renommage, dans le même volume.
 * La fenêtre sans index/ ne dure que le temps de deux rename() ; les services
 * la gèrent en réessayant (cf. lib/index-sync.js). */
export async function promoteBuild(buildPath, indexPath) {
  const oldPath = `${indexPath}.old`

  await rm(oldPath, {recursive: true, force: true})

  try {
    await rename(indexPath, oldPath)
  } catch (error) {
    // Premier build : pas encore d'index publié
    if (error.code !== 'ENOENT') {
      throw error
    }
  }

  await rename(buildPath, indexPath)
  await rm(oldPath, {recursive: true, force: true})
}

/* Valide, signe (manifest) puis publie un build. */
export async function releaseIndex({type, buildPath, indexPath, files, featuresCount, env = process.env, logger = console}) {
  const previousManifest = await readManifest(indexPath)
  const force = env.INDEX_FORCE_RELEASE === '1'

  await validateBuild(buildPath, {
    files,
    featuresCount,
    previousManifest,
    minFeaturesRatio: getMinFeaturesRatio(env),
    force
  })

  const manifest = await writeManifest(buildPath, {type, files, featuresCount})
  await promoteBuild(buildPath, indexPath)

  logger.log(`Index ${type} publié : version ${manifest.version}, ${featuresCount} objets${previousManifest ? ` (précédent : ${previousManifest.featuresCount})` : ''}`)

  return manifest
}
