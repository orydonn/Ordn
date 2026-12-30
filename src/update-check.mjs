// Only fetch release metadata. Never use a URL, script or command from the response.
const releases = [
  ['Ordn', 'ordn', 'https://raw.githubusercontent.com/orydonn/Ordn/main/package.json'],
  ['Electron', 'electron', 'https://registry.npmjs.org/electron/latest'],
]

function parts(version) {
  if (typeof version !== 'string' || !/^\d{1,8}\.\d{1,8}\.\d{1,8}$/.test(version))
    throw new Error('Invalid release version')
  return version.split('.').map(Number)
}

export async function checkUpdates(versions, request = fetch) {
  return Promise.all(
    releases.map(async ([name, id, url]) => {
      const installed = versions[id]
      try {
        const response = await request(url, {
          signal: AbortSignal.timeout(8000),
          redirect: 'error',
          credentials: 'omit',
        })
        if (!response.ok) throw new Error()
        let text = ''
        const decoder = new TextDecoder()
        for await (const chunk of response.body) {
          text += decoder.decode(chunk, { stream: true })
          if (text.length > 65536) throw new Error()
        }
        const metadata = JSON.parse(text + decoder.decode())
        if (metadata.name !== id) throw new Error()
        const current = parts(installed)
        const latest = parts(metadata.version)
        const index = latest.findIndex((component, i) => component !== current[i])
        return {
          name,
          installed,
          latest: metadata.version,
          newer: index !== -1 && latest[index] > current[index],
        }
      } catch {
        return { name, installed, unavailable: true }
      }
    }),
  )
}
