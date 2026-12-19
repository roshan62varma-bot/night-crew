const assert = require('node:assert');
const { add } = require('./src/math.js');

assert.strictEqual(add(2, 3), 5);
process.stdout.write('ok\n');
