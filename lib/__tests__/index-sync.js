import {mkdtemp, mkdir, readFile, readdir, rm, writeFile} from 'node:fs/promises'
import {existsSync} from 'node:fs'
import {tmpdir} from 'node:os'
import path from 'node:path'
import test from 'ava'

import {writeManifest, MANIFEST_FILENAME} from '../index-release.js'
import {copyPublishedIndex, syncIndex, getSyncOptions} from '../index-sync.js'

const FILES = ['poi.mdb', 'poi.rtree', 'dump.rdb']
const silentLogger = {log() {}, error() {}}

async function createTmpDir(t) {
  const tmpDir = await mkdtemp(path.join(tmpdir(), 'index-sync-test-'))
  t.teardown(() => rm(tmpDir, {recursive: true, force: true}))
  return tmpDir
}

async function publish(indexPath, content) {
  await mkdir(indexPath, {recursive: true})
  await Promise.all(FILES.map(file => writeFile(path.join(indexPath, file), `${file}-${content}`)))
  return writeManifest(indexPath, {type: 'poi', files: FILES, featuresCount: 10})
}

test('getSyncOptions', t => {
  t.deepEqual(getSyncOptions({}), {retries: 10, retryDelay: 3000})
  t.deepEqual(getSyncOptions({INDEX_SYNC_RETRIES: '2', INDEX_SYNC_RETRY_DELAY: '10'}), {retries: 2, retryDelay: 10})
})

test('copyPublishedIndex / copie complète avec manifest', async t => {
  const tmpDir = await createTmpDir(t)
  const publishedPath = path.join(tmpDir, 'data', 'index')
  const runtimePath = path.join(tmpDir, 'local', 'poi')
  const manifest = await publish(publishedPath, 'v1')
  await writeFile(path.join(publishedPath, 'poi.mdb-lock'), 'lock')

  const result = await copyPublishedIndex(publishedPath, runtimePath)

  t.true(result.copied)
  t.is(result.manifest.version, manifest.version)
  t.is(await readFile(path.join(runtimePath, 'poi.mdb'), 'utf8'), 'poi.mdb-v1')
  t.true(existsSync(path.join(runtimePath, MANIFEST_FILENAME)))
  // Seuls les fichiers du manifest sont copiés
  t.false(existsSync(path.join(runtimePath, 'poi.mdb-lock')))
  t.deepEqual(await readdir(path.join(tmpDir, 'local')), ['poi'])
})

test('copyPublishedIndex / même version déjà présente', async t => {
  const tmpDir = await createTmpDir(t)
  const publishedPath = path.join(tmpDir, 'data', 'index')
  const runtimePath = path.join(tmpDir, 'local', 'poi')
  await publish(publishedPath, 'v1')

  await copyPublishedIndex(publishedPath, runtimePath)
  const result = await copyPublishedIndex(publishedPath, runtimePath)

  t.false(result.copied)
})

test('copyPublishedIndex / nouvelle version remplace la copie locale', async t => {
  const tmpDir = await createTmpDir(t)
  const publishedPath = path.join(tmpDir, 'data', 'index')
  const runtimePath = path.join(tmpDir, 'local', 'poi')
  await publish(publishedPath, 'v1')
  await copyPublishedIndex(publishedPath, runtimePath)

  await rm(publishedPath, {recursive: true})
  await publish(publishedPath, 'v2')
  const result = await copyPublishedIndex(publishedPath, runtimePath)

  t.true(result.copied)
  t.is(await readFile(path.join(runtimePath, 'poi.mdb'), 'utf8'), 'poi.mdb-v2')
})

test('copyPublishedIndex / pas d\'index publié', async t => {
  const tmpDir = await createTmpDir(t)

  await t.throwsAsync(
    copyPublishedIndex(path.join(tmpDir, 'index'), path.join(tmpDir, 'local')),
    {message: /aucun index publié/}
  )
})

test('copyPublishedIndex / fichier ne correspondant pas au manifest', async t => {
  const tmpDir = await createTmpDir(t)
  const publishedPath = path.join(tmpDir, 'data', 'index')
  const runtimePath = path.join(tmpDir, 'local', 'poi')
  await publish(publishedPath, 'v1')
  await writeFile(path.join(publishedPath, 'poi.rtree'), 'modifié')

  await t.throwsAsync(copyPublishedIndex(publishedPath, runtimePath), {message: /poi\.rtree ne correspond pas/})
  t.false(existsSync(runtimePath))
  t.deepEqual(await readdir(path.join(tmpDir, 'local')), [])
})

test('syncIndex / lecture directe sans INDEX_LOCAL_PATH', async t => {
  const tmpDir = await createTmpDir(t)

  t.is(await syncIndex({type: 'poi', publishedPath: tmpDir, runtimePath: tmpDir, logger: silentLogger}), null)
})

test('syncIndex / réessaie puis échoue', async t => {
  const tmpDir = await createTmpDir(t)

  await t.throwsAsync(
    syncIndex({type: 'poi', publishedPath: path.join(tmpDir, 'index'), runtimePath: path.join(tmpDir, 'local'), retries: 2, retryDelay: 1, logger: silentLogger}),
    {message: /copie impossible après 3 tentatives/}
  )
})

test('syncIndex / index publié pendant les tentatives', async t => {
  const tmpDir = await createTmpDir(t)
  const publishedPath = path.join(tmpDir, 'data', 'index')
  const runtimePath = path.join(tmpDir, 'local', 'poi')

  const logger = {
    log() {},
    async error() {
      // Le premier échec déclenche la publication, comme un ETL qui termine
      await publish(publishedPath, 'v1')
    }
  }

  const manifest = await syncIndex({type: 'poi', publishedPath, runtimePath, retries: 3, retryDelay: 200, logger})

  t.is(manifest.type, 'poi')
  t.is(await readFile(path.join(runtimePath, 'poi.mdb'), 'utf8'), 'poi.mdb-v1')
})
