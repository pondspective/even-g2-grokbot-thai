import { appendFileSync } from 'node:fs'
import { defineConfig } from 'vite'

// base './' so the packed app loads its assets from relative paths inside the Even app.
// Dev only: the phone page POSTs each log line to /__log, appended to dev-log.txt, so the log
// survives the WebView crashing or reloading.
export default defineConfig({
  base: './',
  build: { target: 'es2022' },
  worker: { format: 'es' }, // the wake word worker (src/wake.worker.ts) is a module worker
  plugins: [{
    name: 'dev-log',
    configureServer(server) {
      server.middlewares.use('/__log', (req, res) => {
        let body = ''
        req.on('data', c => { body += c })
        req.on('end', () => {
          appendFileSync('dev-log.txt', `${new Date().toISOString()} ${body}\n`)
          res.statusCode = 204
          res.end()
        })
      })
    },
  }],
})
