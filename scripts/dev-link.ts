// Prints the local app address with a short-lived test token, as the Dashboard would open it.
import { readClaims } from '../server/commerceLayer.ts'
import { request } from '../server/request.ts'

const { access_token } = await request('https://auth.commercelayer.io/oauth/token', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: {
    grant_type: 'client_credentials',
    client_id: process.env.CL_CLIENT_ID,
    client_secret: process.env.CL_CLIENT_SECRET,
  },
})
if (!readClaims(access_token).test) throw new Error('Use Commerce Layer TEST credentials for local development')
console.log(`http://localhost:5173/?mode=test&accessToken=${access_token}`)
