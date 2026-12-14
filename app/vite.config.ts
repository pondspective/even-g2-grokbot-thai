import { defineConfig } from 'vite'

// base './' so the packed app loads its assets from relative paths inside the Even app.
export default defineConfig({ base: './', build: { target: 'es2022' } })
