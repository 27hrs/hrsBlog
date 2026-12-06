import { promises as fs } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import { siteConfig as defaultSiteConfig } from '../../.vitepress/site.config.mjs'
import {
  buildArticleRecord,
  buildIndexData,
  collectImageUrls,
  nowInShanghai,
  renderFeed,
  renderRobots,
  replaceImageUrls,
} from './content.mjs'

const ROOT = fileURLToPath(new URL('../..', import.meta.url))
const ARTICLES_DIR = path.join(ROOT, 'articles')
const DATA_DIR = path.join(ROOT, '.vitepress', 'data')
const PUBLIC_DIR = path.join(ROOT, 'public')
const DATA_FILE = path.join(DATA_DIR, 'articles.json')
const SETTINGS_FILE = path.join(DATA_DIR, 'site-settings.json')

/**
 * 优先使用 sync-settings.mjs 落盘的合并配置（含后台 allowIndexing 等），
 * 文件缺失或损坏时回退 site.config.mjs 本地默认。
 */
async function resolveSiteConfig() {
  try {
    const payload = JSON.parse(await fs.readFile(SETTINGS_FILE, 'utf8'))
    if (payload?.siteConfig && typeof payload.siteConfig === 'object') {
      return { ...defaultSiteConfig, ...payload.siteConfig }
    }
  } catch {
    // 未同步或文件损坏：用本地默认继续。
  }
  return defaultSiteConfig
}

async function ensureDir(directory) {
  await fs.mkdir(directory, { recursive: true })
}

async function exists(file) {
  try {
    await fs.access(file)
    return true
  } catch {
    return false
  }
}

async function writeAtomic(file, contents) {
  await ensureDir(path.dirname(file))
  const temporary = `${file}.tmp-${process.pid}-${Date.now()}`
  await fs.writeFile(temporary, contents)
  await fs.rename(temporary, file)
}

/**
 * 取 API 的站点 origin。
 *
 * BLOG_API_BASE 通常带 /api 后缀，而静态资源挂在站点根（/assets/**），
 * 所以这里只取 origin，不带路径。
 */
function resolveApiOrigin(apiBase) {
  if (!apiBase) return ''
  try {
    return new URL(apiBase).origin
  } catch {
    return ''
  }
}

/** 去掉地址上的 query / hash，只保留路径部分。 */
function cleanAssetPath(url) {
  const value = String(url || '').trim()
  const cut = value.search(/[?#]/)
  return cut >= 0 ? value.slice(0, cut) : value
}

/**
 * 把后端静态资源缓存到 public/ 下的同路径位置。
 *
 * 后端返回的站内地址（/assets/image/**）与 public 下的落盘路径完全一致，
 * 因此成功时不需要改写任何 Markdown，Vite 就能在构建期解析到文件。
 *
 * 只返回结果描述、绝不抛错：调用方决定 warning 口径与兜底策略。
 * @returns {{ status: 'cached'|'skipped'|'failed', reason?: string }}
 */
async function cacheAsset(url, apiBase) {
  const pathname = cleanAssetPath(url)
  if (!pathname || !pathname.startsWith('/assets/') || !apiBase) {
    return { status: 'skipped' }
  }

  const origin = resolveApiOrigin(apiBase)
  if (!origin) return { status: 'skipped' }

  const publicRoot = path.resolve(PUBLIC_DIR)
  const target = path.resolve(PUBLIC_DIR, `.${pathname}`)
  if (!target.startsWith(`${publicRoot}${path.sep}`)) {
    return { status: 'failed', reason: '非法的资源路径' }
  }
  if (await exists(target)) return { status: 'cached' }

  try {
    const response = await fetch(`${origin}${pathname}`, {
      signal: AbortSignal.timeout(10_000),
    })
    if (!response.ok) throw new Error(`HTTP ${response.status}`)

    const buffer = Buffer.from(await response.arrayBuffer())
    await writeAtomic(target, buffer)
    return { status: 'cached' }
  } catch (error) {
    return { status: 'failed', reason: error.message }
  }
}

async function localizeCover(coverUrl, apiBase) {
  const result = await cacheAsset(coverUrl, apiBase)
  return {
    coverUrl,
    warning:
      result.status === 'failed' ? `封面缓存失败 ${coverUrl}: ${result.reason}` : '',
  }
}

/**
 * 本地化正文里的站内图片（/assets/**）。
 *
 * - 成功：URL 保持不变，文件落在 public 下同名路径，Vite 构建期即可解析；
 * - 失败：改写成后端绝对地址（Vite 视为外链、不再当 import 解析），
 *   线上由 nginx 的 try_files 回源兜底。
 *
 * cache 在单次 writeContent 内共享：同一张图只下载一次、只报一次 warning。
 */
async function localizeBodyAssets(content, apiBase, cache) {
  const urls = collectImageUrls(content)
  const internal = urls.filter((url) => url.startsWith('/assets/'))
  const relative = urls.filter(
    (url) => !url.startsWith('/') && !/^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(url),
  )

  const warnings = []
  const replacements = new Map()
  let localized = 0
  let skipped = 0

  for (const url of relative) {
    if (cache.has(url)) continue
    cache.set(url, { status: 'relative' })
    warnings.push(`正文里有相对路径图片，无法自动本地化（请在编辑器里重新上传）：${url}`)
  }

  for (const url of internal) {
    let result = cache.get(url)
    if (!result) {
      result = await cacheAsset(url, apiBase)
      cache.set(url, result)
      if (result.status === 'cached') localized += 1
      if (result.status === 'skipped') skipped += 1
      if (result.status === 'failed') {
        warnings.push(`正文图片缓存失败 ${url}: ${result.reason}`)
      }
    }

    if (result.status === 'failed') {
      const origin = resolveApiOrigin(apiBase)
      if (origin) replacements.set(url, `${origin}${cleanAssetPath(url)}`)
    }
  }

  if (skipped) {
    warnings.push(`有 ${skipped} 张正文图片未本地化（缺少可用的 BLOG_API_BASE）`)
  }

  return {
    content: replacements.size ? replaceImageUrls(content, replacements) : content,
    warnings,
    localized,
  }
}

async function readGeneratedSlugs() {
  const slugs = new Set()
  let entries = []

  try {
    entries = await fs.readdir(ARTICLES_DIR, { withFileTypes: true })
  } catch {
    return slugs
  }

  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.md') || entry.name === 'index.md') continue
    const file = path.join(ARTICLES_DIR, entry.name)
    const head = (await fs.readFile(file, 'utf8')).slice(0, 8000)
    if (!head.includes('generatedBy: "hrsblog-sync"')) continue
    const slug = head.match(/^slug:\s*"([^"]+)"/m)?.[1]
    if (slug) slugs.add(slug)
  }

  return slugs
}

async function removeStaleArticles(nextSlugs) {
  const existing = await readGeneratedSlugs()
  const removed = []

  for (const slug of existing) {
    if (nextSlugs.has(slug)) continue
    const file = path.join(ARTICLES_DIR, `${slug}.md`)
    try {
      await fs.unlink(file)
      removed.push(slug)
    } catch {
      // A file may already be gone; ignore.
    }
  }

  return removed
}

/**
 * @param {object} options
 * @param {Array<object>} options.details API detail DTOs
 * @param {'api'|'fixtures'|'seed'} options.source
 * @param {string} options.siteUrl
 * @param {string} [options.assetBase]
 * @param {string} [options.apiBase] used to cache /assets/** covers and body images
 * @param {object} [options.siteConfig]
 */
export async function writeContent({
  details,
  source,
  siteUrl,
  assetBase = '',
  apiBase = '',
  siteConfig,
}) {
  const effectiveSiteConfig = siteConfig ?? (await resolveSiteConfig())
  await ensureDir(ARTICLES_DIR)
  await ensureDir(DATA_DIR)
  await ensureDir(PUBLIC_DIR)

  const items = []
  const errors = []
  const warnings = []
  // 单次同步内共享：同一张图只下载一次、只报一次 warning。
  const assetCache = new Map()
  let localizedAssets = 0

  for (const detail of details) {
    try {
      const localized = await localizeCover(detail.coverUrl || '', apiBase)
      if (localized.warning) warnings.push(localized.warning)

      const body = await localizeBodyAssets(detail.content || '', apiBase, assetCache)
      warnings.push(...body.warnings)
      localizedAssets += body.localized

      const record = buildArticleRecord(
        { ...detail, coverUrl: localized.coverUrl, content: body.content },
        { assetBase, siteUrl },
      )
      const file = path.join(ARTICLES_DIR, `${record.item.slug}.md`)
      await writeAtomic(file, record.markdown)
      items.push(record.item)
    } catch (error) {
      errors.push({ slug: detail?.slug || '(unknown)', reason: error.message })
    }
  }

  items.sort((a, b) => {
    const byDate = b.publishedAt.localeCompare(a.publishedAt)
    return byDate || String(b.id || '').localeCompare(String(a.id || ''))
  })

  const generatedAt = nowInShanghai()
  const index = buildIndexData(items, { source, siteUrl, generatedAt })
  const nextSlugs = new Set(items.map((item) => item.slug))
  const removed = await removeStaleArticles(nextSlugs)

  await writeAtomic(DATA_FILE, `${JSON.stringify(index, null, 2)}\n`)
  await writeAtomic(
    path.join(PUBLIC_DIR, 'feed.xml'),
    renderFeed({ items, siteConfig: effectiveSiteConfig, siteUrl, generatedAt }),
  )
  await writeAtomic(
    path.join(PUBLIC_DIR, 'robots.txt'),
    renderRobots({ siteUrl, allowIndexing: effectiveSiteConfig.allowIndexing !== false }),
  )

  return {
    count: items.length,
    errors,
    warnings,
    removed,
    generatedAt,
    dataFile: DATA_FILE,
    localizedAssets,
  }
}
