import {mkdtemp, mkdir, readFile, rm, writeFile} from 'node:fs/promises'
import {existsSync} from 'node:fs'
import {tmpdir} from 'node:os'
import path from 'node:path'
import test from 'ava'

import {
  prepareBuildDir,
  readManifest,
  validateBuild,
  writeManifest,
  promoteBuild,
  releaseIndex,
  getMinFeaturesRatio,
  MANIFEST_FILENAME
} from '../index-release.js'

const FILES = ['poi.mdb', 'poi.rtree', 'dump.rdb']
const silentLogger = {log() {}, error() {}}

async function createTmpDir(t) {
  const tmpDir = await mkdtemp(path.join(tmpdir(), 'index-release-test-'))
  t.teardown(() => rm(tmpDir, {recursive: true, force: true}))
  return tmpDir
}

async function writeBuild(dirPath, content = 'v2') {
  await mkdir(dirPath, {recursive: true})
  await Promise.all(FILES.map(file => writeFile(path.join(dirPath, file), `${file}-${content}`)))
}

test('prepareBuildDir / vide un build précédent', async t => {
  const tmpDir = await createTmpDir(t)
  const buildPath = path.join(tmpDir, 'build')
  await writeBuild(buildPath)

  await prepareBuildDir(buildPath)

  t.true(existsSync(buildPath))
  t.false(existsSync(path.join(buildPath, 'poi.mdb')))
})

test('readManifest / absent', async t => {
  const tmpDir = await createTmpDir(t)
  t.is(await readManifest(tmpDir), null)
})

test('getMinFeaturesRatio', t => {
  t.is(getMinFeaturesRatio({}), 0.8)
  t.is(getMinFeaturesRatio({INDEX_MIN_FEATURES_RATIO: '0.5'}), 0.5)
  t.throws(() => getMinFeaturesRatio({INDEX_MIN_FEATURES_RATIO: '2'}), {message: /INDEX_MIN_FEATURES_RATIO/})
})

test('validateBuild / build complet', async t => {
  const tmpDir = await createTmpDir(t)
  await writeBuild(tmpDir)

  await t.notThrowsAsync(validateBuild(tmpDir, {files: FILES, featuresCount: 100}))
})

test('validateBuild / fichier absent ou vide', async t => {
  const tmpDir = await createTmpDir(t)
  await writeFile(path.join(tmpDir, 'poi.mdb'), '')
  await writeFile(path.join(tmpDir, 'poi.rtree'), 'x')

  await t.throwsAsync(
    validateBuild(tmpDir, {files: FILES, featuresCount: 100}),
    {message: /poi\.mdb est vide.*dump\.rdb est absent/}
  )
})

test('validateBuild / aucun objet indexé', async t => {
  const tmpDir = await createTmpDir(t)
  await writeBuild(tmpDir)

  await t.throwsAsync(validateBuild(tmpDir, {files: FILES, featuresCount: 0}), {message: /aucun objet indexé/})
})

test('validateBuild / chute du nombre d\'objets', async t => {
  const tmpDir = await createTmpDir(t)
  await writeBuild(tmpDir)
  const previousManifest = {featuresCount: 1000}

  await t.throwsAsync(
    validateBuild(tmpDir, {files: FILES, featuresCount: 700, previousManifest}),
    {message: /700 objets contre 1000/}
  )
  await t.notThrowsAsync(validateBuild(tmpDir, {files: FILES, featuresCount: 800, previousManifest}))
  await t.notThrowsAsync(validateBuild(tmpDir, {files: FILES, featuresCount: 700, previousManifest, force: true}))
})

test('writeManifest / tailles et empreintes', async t => {
  const tmpDir = await createTmpDir(t)
  await writeBuild(tmpDir)

  const manifest = await writeManifest(tmpDir, {type: 'poi', files: FILES, featuresCount: 42, now: new Date('2026-12-14T00:00:00Z')})

  t.is(manifest.type, 'poi')
  t.is(manifest.featuresCount, 42)
  t.true(manifest.version.startsWith('2026-12-14T00:00:00.000Z-'))
  t.deepEqual(Object.keys(manifest.files), FILES)
  t.is(manifest.files['poi.mdb'].size, 'poi.mdb-v2'.length)
  t.regex(manifest.files['poi.mdb'].sha256, /^[\da-f]{64}$/)
  t.deepEqual(await readManifest(tmpDir), manifest)
})

test('promoteBuild / premier build', async t => {
  const tmpDir = await createTmpDir(t)
  const buildPath = path.join(tmpDir, 'build')
  const indexPath = path.join(tmpDir, 'index')
  await writeBuild(buildPath)

  await promoteBuild(buildPath, indexPath)

  t.false(existsSync(buildPath))
  t.is(await readFile(path.join(indexPath, 'poi.mdb'), 'utf8'), 'poi.mdb-v2')
})

test('promoteBuild / remplace l\'index publié', async t => {
  const tmpDir = await createTmpDir(t)
  const buildPath = path.join(tmpDir, 'build')
  const indexPath = path.join(tmpDir, 'index')
  await writeBuild(indexPath, 'v1')
  await writeFile(path.join(indexPath, 'obsolete.txt'), 'x')
  await writeBuild(buildPath, 'v2')

  await promoteBuild(buildPath, indexPath)

  t.is(await readFile(path.join(indexPath, 'poi.mdb'), 'utf8'), 'poi.mdb-v2')
  t.false(existsSync(path.join(indexPath, 'obsolete.txt')))
  t.false(existsSync(`${indexPath}.old`))
})

test('releaseIndex / publie un build valide', async t => {
  const tmpDir = await createTmpDir(t)
  const buildPath = path.join(tmpDir, 'build')
  const indexPath = path.join(tmpDir, 'index')
  await writeBuild(buildPath)

  const manifest = await releaseIndex({type: 'poi', buildPath, indexPath, files: FILES, featuresCount: 10, env: {}, logger: silentLogger})

  t.deepEqual(await readManifest(indexPath), manifest)
  t.false(existsSync(buildPath))
})

test('releaseIndex / build invalide : index publié intact', async t => {
  const tmpDir = await createTmpDir(t)
  const buildPath = path.join(tmpDir, 'build')
  const indexPath = path.join(tmpDir, 'index')

  await writeBuild(indexPath, 'v1')
  await writeFile(path.join(indexPath, MANIFEST_FILENAME), JSON.stringify({version: 'v1', featuresCount: 1000}))
  await writeBuild(buildPath, 'v2')

  await t.throwsAsync(
    releaseIndex({type: 'poi', buildPath, indexPath, files: FILES, featuresCount: 10, env: {}, logger: silentLogger}),
    {message: /10 objets contre 1000/}
  )

  t.is(await readFile(path.join(indexPath, 'poi.mdb'), 'utf8'), 'poi.mdb-v1')
  const manifest = await readManifest(indexPath)
  t.is(manifest.version, 'v1')
  t.true(existsSync(buildPath))
})

test('releaseIndex / INDEX_FORCE_RELEASE', async t => {
  const tmpDir = await createTmpDir(t)
  const buildPath = path.join(tmpDir, 'build')
  const indexPath = path.join(tmpDir, 'index')

  await writeBuild(indexPath, 'v1')
  await writeFile(path.join(indexPath, MANIFEST_FILENAME), JSON.stringify({version: 'v1', featuresCount: 1000}))
  await writeBuild(buildPath, 'v2')

  await releaseIndex({type: 'poi', buildPath, indexPath, files: FILES, featuresCount: 10, env: {INDEX_FORCE_RELEASE: '1'}, logger: silentLogger})

  t.is(await readFile(path.join(indexPath, 'poi.mdb'), 'utf8'), 'poi.mdb-v2')
})
