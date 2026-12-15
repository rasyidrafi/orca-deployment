// Keep the one-time offer out of process listings. Loaded only for environment add.
const index = process.argv.indexOf('--pairing-code')
if (index > 0 && process.argv[index + 1] === 'stdin') {
  process.argv[index + 1] = require('node:fs').readFileSync(0, 'utf8')
}
