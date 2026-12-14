#!/usr/bin/env node
/* eslint no-await-in-loop: off, unicorn/no-process-exit: off */
import 'dotenv/config.js'

import process from 'node:process'
import path from 'node:path'
import {createReadStream} from 'node:fs'
import {copyFile} from 'node:fs/promises'
import {Transform} from 'node:stream'

import {parse, stringify} from 'ndjson'
import {omit} from 'lodash-es'

import logger from '../../../../lib/logger.js'
import {createImporter} from '../../../../lib/addok/importer.js'
import {createIndexer} from '../../../../lib/spatial-index/indexer.js'
import {prepareBuildDir, releaseIndex} from '../../../../lib/index-release.js'
import {
  POI_DATA_PATH,
  POI_DATA_CATEGORIES_PATH,
  POI_INDEX_PATH,
  POI_INDEX_FILES,
  POI_BUILD_PATH,
  POI_BUILD_MDB_BASE_PATH,
  POI_BUILD_CATEGORIES_PATH
} from '../../util/paths.js'
import {extractFeatures} from './extract.js'

const INPUT_FILE = path.join(POI_DATA_PATH, 'poi.ndjson')

/* Construction dans POI_BUILD_PATH : l'index publié (POI_INDEX_PATH) n'est
 * remplacé qu'une fois le build terminé et validé. */
try {
  await prepareBuildDir(POI_BUILD_PATH)

  let indexerCounter = 0
  const indexer = await createIndexer(POI_BUILD_MDB_BASE_PATH, {
    geometryType: 'Mixed',
    idFn(p) {
      indexerCounter += 1
      if (!p.extrafields || !p.extrafields.cleabs) {
        return indexerCounter
      }

      return p.extrafields.cleabs
    },
    shouldUseTileIndexFn({properties}) {
      return properties.category.includes('administratif') || properties.category.includes('cours d\'eau')
    }
  })

  await indexer.writeFeatures(extractFeatures(INPUT_FILE))

  const addokImporter = await createImporter(POI_BUILD_PATH, './indexes/poi/config/addok.conf')

  // Importing into addok
  let counter = 0
  await addokImporter.batchImport(
    createReadStream(INPUT_FILE)
      .pipe(parse())
      .pipe(new Transform({
        transform(row, enc, cb) {
          const obj = omit(row, ['truegeometry', 'toponym', 'extrafields', 'classification'])
          counter += 1
          obj.id = (row.extrafields && row.extrafields.cleabs !== undefined) ? row.extrafields.cleabs : counter
          cb(null, obj)
        },
        objectMode: true
      }))
      .pipe(stringify())
  )

  // Copy categories file
  await copyFile(POI_DATA_CATEGORIES_PATH, POI_BUILD_CATEGORIES_PATH)

  await indexer.finish()
  await addokImporter.finish()

  await releaseIndex({
    type: 'poi',
    buildPath: POI_BUILD_PATH,
    indexPath: POI_INDEX_PATH,
    files: POI_INDEX_FILES,
    featuresCount: indexer.written,
    logger
  })
} catch (error) {
  logger.error(`Échec de la construction de l'index POI : ${error.message}`)
  logger.error(`L'index publié dans ${POI_INDEX_PATH} est conservé intact ; build partiel laissé dans ${POI_BUILD_PATH} pour analyse`)
  process.exit(1)
}
