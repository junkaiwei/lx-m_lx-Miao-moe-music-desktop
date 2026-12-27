const updateVersionFile = require('./utils/updateChangeLog')

try {
  updateVersionFile(process.argv[2])
} catch (error) {
  console.error(error)
  process.exitCode = 1
}
