/* eslint no-await-in-loop: off */
/* Copie de l'index publié vers un dossier local au service (T1.1).
 *
 * Les services n'ouvrent jamais l'index directement sur le volume partagé :
 * - LMDB n'est pas fiable sur NFS (cas d'un volume Longhorn RWX) ;
 * - redis-server écrit dans son dossier et LMDB crée son .mdb-lock, ce qui
 *   est impossible sur un montage en lecture seule ;
 * - l'ETL peut publier un nouvel index sans toucher aux fichiers ouverts.
 *
 * Activé par INDEX_LOCAL_PATH. Sans cette variable, le service lit
 * directement <DATA_PATH>/<type>/index, comme avant.
 */
import process from 'node:process'
import path from 'node:path'
import {copyFile, mkdir, rename, rm} from 'node:fs/promises'
import {setTimeout} from 'node:timers/promises'

import {computeFileInfo, readManifest, MANIFEST_FILENAME} from './index-release.js'

const DEFAULT_RETRIES = 10
const DEFAULT_RETRY_DELAY = 3000

export function getSyncOptions(env = process.env) {
  return {
    retries: env.INDEX_SYNC_RETRIES ? Number.parseInt(env.INDEX_SYNC_RETRIES, 10) : DEFAULT_RETRIES,
    retryDelay: env.INDEX_SYNC_RETRY_DELAY ? Number.parseInt(env.INDEX_SYNC_RETRY_DELAY, 10) : DEFAULT_RETRY_DELAY
  }
}

/* Une tentative de copie. Lève une erreur si l'index publié est absent,
 * incomplet ou a changé pendant la copie : l'appelant réessaie. */
export async function copyPublishedIndex(publishedPath, runtimePath) {
  const manifest = await readManifest(publishedPath)

  if (!manifest) {
    throw new Error(`aucun index publié dans ${publishedPath} (${MANIFEST_FILENAME} absent)`)
  }

  const localManifest = await readManifest(runtimePath)

  if (localManifest?.version === manifest.version) {
    return {manifest, copied: false}
  }

  const tmpPath = `${runtimePath}.tmp-${process.pid}`
  await rm(tmpPath, {recursive: true, force: true})
  await mkdir(tmpPath, {recursive: true})

  try {
    for (const [file, expected] of Object.entries(manifest.files)) {
      const destPath = path.join(tmpPath, file)
      await copyFile(path.join(publishedPath, file), destPath)

      const actual = await computeFileInfo(destPath)

      if (actual.size !== expected.size || actual.sha256 !== expected.sha256) {
        throw new Error(`${file} ne correspond pas au manifest (index en cours de remplacement ?)`)
      }
    }

    // L'ETL a pu publier pendant la copie : on ne garde qu'une copie cohérente
    const manifestAfter = await readManifest(publishedPath)

    if (manifestAfter?.version !== manifest.version) {
      throw new Error('l\'index publié a changé pendant la copie')
    }

    // Le manifest est copié en dernier : il atteste que la copie locale est complète
    await copyFile(path.join(publishedPath, MANIFEST_FILENAME), path.join(tmpPath, MANIFEST_FILENAME))

    await rm(runtimePath, {recursive: true, force: true})
    await rename(tmpPath, runtimePath)
  } catch (error) {
    await rm(tmpPath, {recursive: true, force: true})
    throw error
  }

  return {manifest, copied: true}
}

export async function syncIndex({type, publishedPath, runtimePath, retries = DEFAULT_RETRIES, retryDelay = DEFAULT_RETRY_DELAY, logger = console}) {
  if (path.resolve(publishedPath) === path.resolve(runtimePath)) {
    logger.log(`Index ${type} : lecture directe de ${publishedPath} (INDEX_LOCAL_PATH non défini)`)
    return null
  }

  await mkdir(path.dirname(runtimePath), {recursive: true})

  for (let attempt = 1; attempt <= retries + 1; attempt++) {
    try {
      const {manifest, copied} = await copyPublishedIndex(publishedPath, runtimePath)

      logger.log(copied
        ? `Index ${type} : version ${manifest.version} copiée dans ${runtimePath}`
        : `Index ${type} : version ${manifest.version} déjà présente dans ${runtimePath}`)

      return manifest
    } catch (error) {
      if (attempt > retries) {
        throw new Error(`Index ${type} : copie impossible après ${attempt} tentatives — ${error.message}`)
      }

      logger.error(`Index ${type} : tentative ${attempt} échouée (${error.message}), nouvel essai dans ${retryDelay} ms`)
      await setTimeout(retryDelay)
    }
  }
}
