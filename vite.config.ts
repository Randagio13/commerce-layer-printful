import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

export default defineConfig({
  plugins: [react()],
  // app-elements installs its own pinned React, and two copies break hooks
  resolve: { dedupe: ['react', 'react-dom', 'react-hook-form'] },
  server: { proxy: { '/api': 'http://localhost:3000' } },
})
