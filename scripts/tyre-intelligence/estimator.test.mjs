import test from 'node:test';
import assert from 'node:assert/strict';
import { evaluate } from './estimator.mjs';

function sample(session, start, rate, extra = {}) {
  return { session, start, end: start + 10, wheel: 0, rate, laps: 10,
    temp: null, fuel: null, load: null, ...extra };
}

const history = [sample('a', 0, 1), sample('a', 10, 2), sample('b', 30, 3)];

test('cold until three prior intervals from two other sessions on this wheel', () => {
  const target = sample('c', 50, 0);
  const rows = evaluate(Object.freeze([target, ...history].reverse()));
  assert.deepEqual(rows.slice(0, 3), history.map(({ session, wheel, start, end, rate }) =>
    ({ session, wheel, start, end, forecast: null, actual: rate, baseline: null, error: null })));
  assert.deepEqual(rows[3], { session: 'c', wheel: 0, start: 50, end: 60,
    forecast: 2, actual: 0, baseline: 2, error: 2 });
  for (const change of [{ session: 'a' }, { session: 'c' }, { wheel: 1 }, { end: 50 }, { end: 51 }]) {
    assert.equal(evaluate([...history.slice(0, 2), { ...history[2], ...change }, target]).at(-1).forecast, null);
  }
});

test('deduplicates, rejects conflicts, and never replaces an earlier closed interval with a later overlap', () => {
  const [first, second] = history;
  const rows = [first, { ...first }, second, sample('a', 5, 4), sample('a', 0, 2, { wheel: 1 })];
  assert.deepEqual(evaluate(rows.reverse()).map(r => [r.start, r.wheel]), [[0, 0], [0, 1], [10, 0]]);
  assert.deepEqual(evaluate([first, { ...first, rate: 3 }, first]), []);
  assert.equal(evaluate([...history, first, sample('c', 50, 1)]).at(-1).baseline, 2);
});

test('rejects invalid anchors, identities, spans and physically impossible labels', () => {
  const invalid = [{ session: ' ' }, { session: 1 }, { wheel: 4 }, { wheel: -1 }, { wheel: 0.1 },
    { start: -1 }, { start: null }, { end: 0 }, { end: 1.1 }, { end: Infinity }, { laps: 2 },
    { laps: 3.5 }, { rate: '1' }, { rate: NaN }, { rate: -1 }, { rate: 6 }, { rate: 5, laps: 21 }];
  for (const change of invalid) assert.deepEqual(evaluate([null, { ...history[0], ...change }]), []);
  assert.deepEqual(evaluate([]), []);
});

for (const [field, key, low, high] of [['temp', 'startTemp', 20, 40], ['fuel', 'startFuel', 0, 80], ['load', 'startLoad', 1, 3]]) {
  test(`${key} changes the forecast; target means, duration, labels and future rows cannot`, () => {
    const prior = history.map((row, i) => ({ ...row, [field]: i === 0 ? low : high }));
    const target = sample('c', 50, 1, { [field]: low });
    const predict = extra => evaluate([...prior, { ...target, ...extra }]).at(-1);
    assert.equal(predict({}).forecast, 2);
    assert.equal(predict({ [key]: NaN }).forecast, 2);
    const frozen = predict({ [key]: low });
    assert.equal(frozen.baseline, 2);
    assert.ok(frozen.forecast < 2);
    assert.ok(predict({ [key]: high }).forecast > frozen.forecast);
    const changed = evaluate([...prior, { ...target, [key]: low, [field]: high, rate: 4, laps: 3, end: 90 },
      sample('d', 42, 4, { [field]: low }), sample('e', 70, 5, { [field]: low })]);
    assert.equal(changed.find(row => row.session === 'c').forecast, frozen.forecast);
  });
}

test('prefer recorded starts to historical means; one comparable session is insufficient', () => {
  const prior = history.map((row, i) => ({ ...row, startTemp: i === 0 ? 20 : 40, temp: 40 }));
  const target = sample('c', 50, 0, { startTemp: 20 });
  assert.equal(evaluate([...prior, target]).at(-1).forecast, 1);
  assert.equal(evaluate([...prior.slice(0, 2), history[2], target]).at(-1).forecast, 2);
});

test('late overlapping close cannot change an earlier forecast', () => {
  const target = sample('c', 50, 0);
  const overlap = sample('b', 25, 5, { end: 70 });
  assert.deepEqual(evaluate([overlap, ...history, target]), evaluate([...history, target]));
});

test('short outlier loses influence against longer measurements with equal context', () => {
  const prior = [1, 1, 5, 5].map((rate, i) => sample(String(i), i * 10, rate, { temp: 20 }));
  const target = sample('t', 50, 1, { startTemp: 20 });
  assert.equal(evaluate([...prior, target]).at(-1).forecast, 3);
  prior[3].laps = 3;
  const result = evaluate([...prior, target]).at(-1);
  assert.equal(result.baseline, 3);
  assert.equal(result.forecast, 1);
});

test('baseline uses only the last thirty eligible intervals, not the current session', () => {
  const prior = Array.from({ length: 31 }, (_, i) => sample(String(i), i * 10, i < 16 ? 1 : 3));
  const rows = evaluate([...prior, sample('t', 320, 4), sample('t', 340, 4)]);
  assert.equal(rows.at(-1).baseline, 2);
});
