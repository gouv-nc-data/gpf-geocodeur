import test from 'ava'
import {getEsriDisplayLabel, searchResult2Candidates} from '../esriGeocode.js'

test('getEsriDisplayLabel / adresse : label conservé', t => {
  t.is(getEsriDisplayLabel({label: '1 rue A 98800 NOUMEA', name: 'rue A', city: 'NOUMEA'}), '1 rue A 98800 NOUMEA')
})

test('getEsriDisplayLabel / POI : ajout de la commune', t => {
  t.is(getEsriDisplayLabel({name: 'Trara', city: 'PAITA'}), 'Trara, PAITA')
})

test('getEsriDisplayLabel / commune déjà dans le nom', t => {
  t.is(getEsriDisplayLabel({name: 'Lot 12, POUEBO - 4574-483047', city: 'POUEBO'}), 'Lot 12, POUEBO - 4574-483047')
})

test('getEsriDisplayLabel / sans commune ou sans nom', t => {
  t.is(getEsriDisplayLabel({name: 'Trara'}), 'Trara')
  t.is(getEsriDisplayLabel({city: 'PAITA'}), 'PAITA')
})

const feature = {
  type: 'Feature',
  geometry: {type: 'Point', coordinates: [166.3, -22.05]},
  properties: {id: 'x', name: 'Trara', city: 'PAITA', citycode: '98821', score: 0.8, _type: 'poi'}
}

test('searchResult2Candidates / sans outSR : address avec commune et extent en degrés', t => {
  const [candidate] = searchResult2Candidates([feature], null).candidates
  t.is(candidate.address, 'Trara, PAITA')
  t.is(candidate.attributes.label, 'Trara, PAITA')
  t.true(Math.abs(candidate.extent.xmin - 166.2999) < 1e-9)
  t.true(Math.abs(candidate.extent.ymax - -22.0499) < 1e-9)
})

test('searchResult2Candidates / outSR 3163 : extent en mètres', t => {
  const [candidate] = searchResult2Candidates([feature], 3163).candidates
  t.is(candidate.extent.xmax - candidate.location.x, 100)
})
