/** Asset Library: the user's bought music, sound effects and 3D packs, searchable file by file. */

import { z } from 'zod'
import { READ, WRITE, toolkit, type Register } from '../helpers.js'

const FIRST =
  'Check this before generating or buying sound effects, music, ambience, voice lines, 3D models or textures: offer what the user already owns, and generate only when nothing fits or they ask for something new.'

export const register: Register = (server, client) => {
  const { tool } = toolkit(server)

  tool(
    'search_asset_library',
    'Search the Asset Library',
    `Search the user's bought sound effects, music and 3D assets by what they should sound or look like ("bow drawing", "footsteps gravel", "dark choir loop"). ${FIRST} Returns results (every word matched, format copies grouped as variants) and related (close matches, show them after the main list).`,
    {
      q: z.string().describe('Plain words, like "bow drawing". Filler such as "sfx" is ignored.'),
      kind: z.enum(['music', 'sfx', 'ambience', 'voice', 'ui', '3d', 'texture', 'doc']).optional(),
      ext: z.string().optional().describe('File type, like wav, ogg or fbx.'),
      pack: z.string().uuid().optional().describe('Only this pack (packId from list_asset_packs).'),
      loop: z.boolean().optional().describe('true = loops only.'),
      minBpm: z.number().optional(),
      maxBpm: z.number().optional(),
      limit: z.number().int().min(1).max(200).optional().describe('Main results, default 30.'),
      offset: z.number().int().min(0).optional(),
      relatedLimit: z.number().int().min(0).max(100).optional().describe('Close matches, default 15.'),
    },
    READ,
    (args) => client.searchLibrary(args),
  )

  tool(
    'list_asset_packs',
    'List Asset Library packs',
    'Packs in the library folders with title, file count, kinds, vendor, licence and index status.',
    {},
    READ,
    () => client.listLibraryPacks(),
  )

  tool(
    'save_library_asset',
    'Save an asset to disk',
    'Pull one file out of its pack zip and write it to a local path (for a game project, an edit, a render). Bought packs may be used in the user\'s projects, not redistributed.',
    {
      assetId: z.string().uuid().describe('assetId from search_asset_library.'),
      path: z.string().min(1).describe('Absolute file path to write, or a directory to keep the original file name.'),
    },
    WRITE,
    async ({ assetId, path }) => {
      const { stat, writeFile, mkdir } = await import('node:fs/promises')
      const { join, dirname, basename } = await import('node:path')
      const meta = (await client.getLibraryAsset(assetId)) as { path: string; name: string }
      let target = path
      const isDir = await stat(path).then((s) => s.isDirectory()).catch(() => false)
      if (isDir || path.endsWith('/')) target = join(path, basename(meta.path))
      await mkdir(dirname(target), { recursive: true })
      const body = await client.downloadLibraryAsset(assetId)
      await writeFile(target, body.bytes)
      return { saved: target, bytes: body.size, mimeType: body.mimeType, name: meta.name }
    },
  )
}
