import test from 'ava'
import mock from 'mock-fs'
import readJson from '../read-json.js'

test.before(() => {
  mock({
    'fake.json': '{"foo": "bar"}'
  })
})

test.after(() => {
  mock.restore()
})

test('readJson', async t => {
  const result = await readJson('fake.json')
  // Restaurer le vrai fs avant les assertions : ava les formate avec des modules
  // chargés à la demande, introuvables tant que mock-fs est actif
  mock.restore()

  t.deepEqual(result, {foo: 'bar'})
})
