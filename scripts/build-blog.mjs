/**
 * 블로그 정적 페이지 빌드
 *
 * Velog 에서 글을 받아 blog/posts/<slug>/index.html 로 미리 렌더링하고
 * blog/sitemap.xml, blog/rss.xml 을 생성한다.
 * 루트 sitemap-pages.xml(홈·프로젝트 페이지)도 git 최종 수정일 기준으로 함께 갱신한다.
 * 검색엔진이 JS 없이도 글 본문·메타를 읽을 수 있게 하기 위한 용도.
 *
 *   cd scripts && npm install && node build-blog.mjs
 */
import { marked } from 'marked';
import hljs from 'highlight.js';
import { mkdir, writeFile, readFile, readdir, rm, stat } from 'node:fs/promises';
import { imageSize } from 'image-size';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

const VELOG_API  = 'https://v3.velog.io/graphql';
const VELOG_USER = 'njw';
const SITE     = 'https://njw.kro.kr';
const ROOT     = join(dirname(fileURLToPath(import.meta.url)), '..');
const OUT      = join(ROOT, 'blog', 'posts');

// Velog 에서 글을 바로 읽는다. 전에는 Cloudflare Worker(D1)를 거쳤는데, Velog 가 v2 API 를 없앤 뒤(410)
// Worker 가 오류를 '글 0개 동기화 완료'로 넘겨 멈춘 걸 알 수 없었음 → 못 읽으면 던져서 워크플로가 실패로 보이게 한다
async function velog(query, input) {
  const res = await fetch(VELOG_API, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ query, variables: { input } }),
  });
  if (!res.ok) throw new Error(`Velog HTTP ${res.status}`);
  const json = await res.json();
  if (json.errors?.length || !json.data) throw new Error(`Velog: ${json.errors?.[0]?.message || '응답에 data 가 없음'}`);
  return json.data;
}

async function fetchPosts() {
  const LIMIT = 50;
  const slugs = new Set();
  for (let cursor; ;) {
    const { posts } = await velog(
      'query Posts($input: GetPostsInput!) { posts(input: $input) { id url_slug } }',
      { username: VELOG_USER, limit: LIMIT, ...(cursor && { cursor }) },
    );
    const before = slugs.size;
    for (const p of posts || []) slugs.add(p.url_slug);
    if (!posts || posts.length < LIMIT || slugs.size === before) break;
    cursor = posts[posts.length - 1].id;
  }
  if (!slugs.size) throw new Error('Velog 글 목록이 비어 있음');   // 빈 목록으로 기존 글을 지우지 않게

  const out = [];
  for (const url_slug of slugs) {
    const { post } = await velog(
      `query Post($input: ReadPostInput!) {
        post(input: $input) { id title url_slug body short_description thumbnail tags released_at series { name } }
      }`,
      { username: VELOG_USER, url_slug },
    );
    if (!post) throw new Error(`Velog 글을 못 읽음: ${url_slug}`);
    out.push({
      id: post.id,
      title: post.title,
      slug: post.url_slug,
      body: post.body,
      short_description: post.short_description || '',
      thumbnail: post.thumbnail || null,
      tags: post.tags || [],
      series_name: post.series?.name || null,
      display_date: post.released_at,
      original_date: post.released_at,
    });
  }
  return out;
}

const esc = s => String(s ?? '')
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
const encSlug = slug => encodeURIComponent(slug);
const cdata   = html => String(html).split(']]>').join(']]]]><![CDATA[>');
const postUrl = slug => `${SITE}/blog/posts/${encSlug(slug)}/`;
// 날짜는 실행 환경(로컬 KST / GitHub 러너 UTC)과 무관하게 항상 한국시간 기준으로 표기
const kstYmd  = iso => new Date(new Date(iso).getTime() + 9 * 3600e3).toISOString().slice(0, 10);
const fmtDate = iso => kstYmd(iso).replace(/-/g, '.');
const stripMd = md => String(md ?? '')
  .replace(/```[\s\S]*?```/g, ' ')
  .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
  .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
  .replace(/[#>*_`~-]+/g, ' ')
  .replace(/\s+/g, ' ')
  .trim();

// 본문 마크다운의 # 제목은 h2부터 시작(페이지 h1은 글 제목 하나만), 이미지는 lazy + alt 보완
let currentTitle = '';
let lastHeading = 1;   // 제목 단계 건너뛰기(h2 → h5 등) 방지용: 직전 단계 +1 까지만 허용
marked.use({
  breaks: true,
  gfm: true,
  renderer: {
    heading(text, level) {                     // marked v9 시그니처
      const d = Math.min(level + 1, lastHeading + 1, 6);
      lastHeading = d;
      return `<h${d}>${text}</h${d}>\n`;
    },
    // 코드 하이라이팅을 빌드 시점에 처리 → 클라이언트에서 highlight.js 실행 불필요
    code(code, infostring) {
      const lang = (infostring || '').trim().split(/\s+/)[0];
      const out = lang && hljs.getLanguage(lang)
        ? hljs.highlight(code, { language: lang, ignoreIllegals: true })
        : hljs.highlightAuto(code);
      const cls = out.language ? ` class="hljs language-${esc(out.language)}"` : ' class="hljs"';
      return `<pre><code${cls}>${out.value}</code></pre>\n`;
    },
    // 본문의 외부 링크는 새 탭 + noopener (한 페이지 구조가 아니라 필수는 아니지만 사이트 전체 규칙에 맞춤)
    link(href, title, text) {
      const ext = /^https?:\/\//.test(href) && !href.startsWith(SITE);
      const t = title ? ` title="${esc(title)}"` : '';
      return `<a href="${esc(href)}"${t}${ext ? ' target="_blank" rel="noopener"' : ''}>${text}</a>`;
    },
    image(href, title, text) {
      const alt = text || currentTitle;
      const t = title ? ` title="${esc(title)}"` : '';
      const dim = imageDims[href];
      const wh = dim ? ` width="${dim.w}" height="${dim.h}"` : '';   // 크기를 알면 CLS 방지용으로 명시
      return `<img src="${esc(href)}" alt="${esc(alt)}"${t}${wh} loading="lazy" decoding="async">`;
    },
  },
});

// 본문 이미지 크기 캐시 (scripts/image-dims.json). 새 이미지만 앞부분 256KB 를 받아 헤더에서 크기를 읽는다
const DIMS_PATH = join(dirname(fileURLToPath(import.meta.url)), 'image-dims.json');
let imageDims = {};
async function loadImageDims() {
  try { imageDims = JSON.parse(await readFile(DIMS_PATH, 'utf8')); } catch { imageDims = {}; }
}
async function probeImageDims(posts) {
  const urls = new Set();
  for (const p of posts) {
    if (p.thumbnail) urls.add(p.thumbnail);
    for (const m of String(p.body || '').matchAll(/!\[[^\]]*\]\(([^)\s]+)/g)) urls.add(m[1]);
  }
  let added = 0;
  for (const u of urls) {
    if (imageDims[u] !== undefined) continue;
    try {
      const r = await fetch(u, { headers: { Range: 'bytes=0-262143' } });
      const buf = Buffer.from(await r.arrayBuffer());
      const d = imageSize(buf);
      imageDims[u] = d.width && d.height ? { w: d.width, h: d.height } : null;
      added++;
    } catch { imageDims[u] = null; }   // 못 읽은 이미지는 null 로 기록해 매번 재시도하지 않음
  }
  if (added) await writeFile(DIMS_PATH, JSON.stringify(imageDims, null, 0) + '\n');
  return added;
}

// description: 문장 경계에서 자르기 (단어 중간에서 끊기지 않게)
function summarize(post, max = 120) {
  const text = (post.short_description || stripMd(post.body)).replace(/\s+/g, ' ').trim();
  if (text.length <= max) return text;
  const cut = text.slice(0, max);
  const end = Math.max(cut.lastIndexOf('다.'), cut.lastIndexOf('. '), cut.lastIndexOf('! '), cut.lastIndexOf('? '));
  if (end > max * 0.4) return cut.slice(0, end + (cut[end] === '다' ? 2 : 1)).trim();
  const sp = cut.lastIndexOf(' ');
  return (sp > max * 0.5 ? cut.slice(0, sp) : cut).trim() + '…';
}

function renderBody(post) {
  currentTitle = post.title;
  lastHeading = 1;
  return marked.parse(post.body || '').replace(/<strong>/g, '<b>').replace(/<\/strong>/g, '</b>');
}

let vendorCss = '';
async function loadVendorCss() {
  const dir = join(ROOT, 'blog', 'vendor');
  vendorCss = (await readFile(join(dir, 'github-markdown-dark.min.css'), 'utf8')).trim() + '\n'
            + (await readFile(join(dir, 'hljs-github-dark.min.css'), 'utf8')).trim();
}

function renderPage(post) {
  const url   = postUrl(post.slug);
  const title = `${post.title} | nogarden.log`;
  const desc  = summarize(post);
  currentTitle = post.title;
  const tags  = post.tags || [];
  const image = post.thumbnail || `${SITE}/img/project/background.jpg`;
  const body  = renderBody(post);

  const ld = {
    '@context': 'https://schema.org',
    '@type': 'BlogPosting',
    mainEntityOfPage: url,
    headline: post.title,
    description: desc,
    image,
    datePublished: post.original_date || post.display_date,
    dateModified: post.display_date,
    keywords: tags.join(', '),
    inLanguage: 'ko',
    author: { '@type': 'Person', '@id': `${SITE}/#person`, name: '노정원', url: SITE + '/' },
    publisher: { '@type': 'Person', name: '노정원', url: SITE + '/' },
  };

  return `<!DOCTYPE html>
<html lang="ko">

<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>${esc(title)}</title>
    <meta name="description" content="${esc(desc)}">
    <meta name="author" content="노정원">
    <meta name="keywords" content="${esc(['노정원', ...tags].join(', '))}">
    <link rel="canonical" href="${url}">
    <meta property="og:type" content="article">
    <meta property="og:locale" content="ko_KR">
    <meta property="og:site_name" content="nogarden.log">
    <meta property="og:title" content="${esc(post.title)}">
    <meta property="og:description" content="${esc(desc)}">
    <meta property="og:image" content="${esc(image)}">
    <meta property="og:url" content="${url}">
    <meta property="article:published_time" content="${esc(post.original_date || post.display_date)}">
    <meta property="article:author" content="${SITE}/">
    ${tags.map(t => `<meta property="article:tag" content="${esc(t)}">`).join('\n    ')}
    <meta name="twitter:card" content="summary_large_image">
    <meta name="twitter:title" content="${esc(post.title)}">
    <meta name="twitter:description" content="${esc(desc)}">
    <meta name="twitter:image" content="${esc(image)}">
    <script type="application/ld+json">${JSON.stringify(ld)}</script>
    <link rel="alternate" type="application/rss+xml" title="nogarden.log — 노정원 개발 블로그" href="${SITE}/blog/rss.xml">
    <link rel="me" href="https://github.com/njwon">
    <link rel="me" href="https://velog.io/@njw">
    <link rel="preconnect" href="https://cdn.jsdelivr.net" crossorigin>
    <link rel="preconnect" href="https://velog.velcdn.com">
    <link rel="stylesheet" href="/css/font.css" />
    <link rel="stylesheet" href="/css/pretendard.css">
    <link rel="stylesheet" href="/blog/blog.css" />
    <link rel="icon" href="${SITE}/favicon.ico" sizes="48x48">
    <link rel="icon" href="${SITE}/img/favicon.png" type="image/png" sizes="192x192">
    <link rel="apple-touch-icon" href="${SITE}/img/apple-touch-icon.png">
    <!-- 마크다운·코드 하이라이트 테마는 인라인 (blog/vendor/). CDN 비동기 로드는 첫 그리기 뒤에 긴 글 전체를 다시 배치해
         모바일에서 TBT·CLS 를 크게 만들었음 -->
    <style>${vendorCss}</style>
</head>

<body>
    <div class="noise"></div>

    <header class="header" id="header">
        <div class="header-row">
            <div class="header-info">
                <a href="/blog/" class="back-link">&#8592; Blog</a>
                <p class="blog-title"><a href="/blog/" style="color:inherit;text-decoration:none">nogarden.log</a></p>
                <p class="blog-desc"><a href="/" rel="author" style="color:inherit">노정원(njwon)</a>의 개발 블로그 · 어제보다 더 나은 오늘, 오늘보다 더 나은 내일의 코드를 짠다.</p>
            </div>
        </div>
    </header>
    <script>
    // 헤더 자리(--header-h)를 잡고, 스크롤하면 헤더 축소. 페인트 전에 돌도록 헤더 바로 뒤에 둔다
    (function () {
        var header = document.getElementById('header'), root = document.documentElement;
        var scrolled = false, ticking = false;
        function fit() { if (!scrolled) root.style.setProperty('--header-h', header.offsetHeight + 'px'); }
        fit();
        if (window.ResizeObserver) new ResizeObserver(fit).observe(header);
        window.addEventListener('scroll', function () {
            if (ticking) return;
            ticking = true;
            requestAnimationFrame(function () {
                ticking = false;
                var y = window.scrollY;
                if (!scrolled && y > 120) { scrolled = true; header.classList.add('scrolled'); }
                else if (scrolled && y < 30) { scrolled = false; header.classList.remove('scrolled'); }
            });
        }, { passive: true });
    })();
    </script>

    <main class="post-container">
        <article class="post-article">
            <div class="post-header">
                <h1 class="post-title">${esc(post.title)}</h1>
                <div class="post-meta">
                    <a class="post-author" href="/" rel="author">노정원</a>
                    <time class="post-date" datetime="${esc(post.display_date)}">${fmtDate(post.display_date)}</time>
                    ${post.series_name ? `<span class="post-series">${esc(post.series_name)}</span>` : ''}
                </div>
                <div class="post-tags">${tags.map(t => `<span class="post-tag">${esc(t)}</span>`).join('')}</div>
            </div>
            ${post.thumbnail ? `<div class="post-thumbnail-wrap"><img class="post-thumbnail" src="${esc(post.thumbnail)}" alt="${esc(post.title)} 썸네일"${imageDims[post.thumbnail] ? ` width="${imageDims[post.thumbnail].w}" height="${imageDims[post.thumbnail].h}"` : ''} fetchpriority="high"></div>` : ''}
            <div class="post-body markdown-body">
${body}
            </div>
            <aside class="author-box">
                <img src="/img/about/me.webp" width="56" height="56" alt="노정원 프로필 사진" loading="lazy">
                <div>
                    <strong>노정원 (njwon)</strong>
                    <p>수원정보과학고등학교에 재학 중인 네트워크·정보보안·백엔드·인프라 개발자.
                    <a href="/" rel="author">포트폴리오 보기</a> · <a href="https://github.com/njwon" rel="me noopener" target="_blank">GitHub</a></p>
                </div>
            </aside>
        </article>
    </main>

    <footer class="blog-footer">
        <div>Copyright &copy;2024–<span class="copy-year">${new Date().getFullYear()}</span> All rights reserved by jeongwon.</div>
    </footer>

    <script>
    document.querySelectorAll('.copy-year').forEach(function (el) { el.textContent = new Date().getFullYear(); });
    </script>
</body>

</html>
`;
}

function renderSitemap(posts) {
  const items = posts.map(p => `  <url>
    <loc>${postUrl(p.slug)}</loc>
    <lastmod>${kstYmd(p.display_date)}</lastmod>
  </url>`).join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
  <url>
    <loc>${SITE}/blog/</loc>
    <lastmod>${posts[0] ? kstYmd(posts[0].display_date) : kstYmd(Date.now())}</lastmod>
  </url>
${items}
</urlset>
`;
}

// 파일이 마지막으로 바뀐 커밋 날짜(YYYY-MM-DD). git 이력이 없으면 파일 mtime 으로 대체
async function lastMod(relPath) {
  try {
    const out = execFileSync('git', ['log', '-1', '--format=%cs', '--', relPath], { cwd: ROOT }).toString().trim();
    if (out) return out;
  } catch {}
  return (await stat(join(ROOT, relPath))).mtime.toISOString().slice(0, 10);
}

// 홈 + projects/*/index.html 을 훑어 루트 사이트맵을 만든다
async function renderPagesSitemap() {
  const pages = [{ url: `${SITE}/`, path: 'index.html' }];
  const projDir = join(ROOT, 'projects');
  for (const d of (await readdir(projDir, { withFileTypes: true })).filter(e => e.isDirectory()).map(e => e.name).sort()) {
    try {
      await stat(join(projDir, d, 'index.html'));
      pages.push({ url: `${SITE}/projects/${d}/`, path: `projects/${d}/index.html` });
    } catch {}
  }
  const items = [];
  for (const p of pages) items.push(`  <url>
    <loc>${p.url}</loc>
    <lastmod>${await lastMod(p.path)}</lastmod>
  </url>`);
  return `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${items.join('\n')}
</urlset>
`;
}

function renderRss(posts) {
  const items = posts.map(p => `    <item>
      <title>${esc(p.title)}</title>
      <link>${postUrl(p.slug)}</link>
      <guid isPermaLink="true">${postUrl(p.slug)}</guid>
      <pubDate>${new Date(p.display_date).toUTCString()}</pubDate>
      <description><![CDATA[${cdata(renderBody(p))}]]></description>
      <author>njwon19@gmail.com (노정원)</author>
      ${(p.tags || []).map(t => `<category>${esc(t)}</category>`).join('')}
    </item>`).join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom">
  <channel>
    <title>nogarden.log</title>
    <link>${SITE}/blog/</link>
    <description>노정원의 개발 블로그 - 네트워크·정보보안·백엔드</description>
    <language>ko</language>
    <lastBuildDate>${new Date(posts[0]?.display_date ?? Date.now()).toUTCString()}</lastBuildDate>
    <atom:link href="${SITE}/blog/rss.xml" rel="self" type="application/rss+xml" />
${items}
  </channel>
</rss>
`;
}

async function main() {
  const posts = await fetchPosts();
  posts.sort((a, b) => new Date(b.display_date) - new Date(a.display_date));
  await loadImageDims();
  await loadVendorCss();
  const probed = await probeImageDims(posts);
  if (probed) console.log(`이미지 크기 ${probed}개 새로 조회`);

  // 삭제된 글의 디렉터리 정리
  await mkdir(OUT, { recursive: true });
  const keep = new Set(posts.map(p => p.slug));
  for (const d of await readdir(OUT)) if (!keep.has(d)) await rm(join(OUT, d), { recursive: true });

  for (const p of posts) {
    const dir = join(OUT, p.slug);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'index.html'), renderPage(p));
  }
  // 목록 페이지는 JS로 그려지므로, 크롤러가 따라갈 수 있는 정적 링크 목록을 심어둔다
  const indexPath = join(ROOT, 'blog', 'index.html');
  const index = await readFile(indexPath, 'utf8');
  const links = `<!-- STATIC-POSTS:START -->
    <nav class="sr-only" aria-label="전체 글 목록">
        <ul>
${posts.map(p => `            <li><a href="posts/${encSlug(p.slug)}/">${esc(p.title)}</a></li>`).join('\n')}
        </ul>
    </nav>
    <!-- STATIC-POSTS:END -->`;
  const cards = `<!-- STATIC-CARDS:START -->
${posts.slice(0, 5).map((p, i) => `        <a class="post-card post-card-link" href="posts/${encSlug(p.slug)}/">
            ${p.thumbnail ? `<img class="post-card-thumb" src="${esc(p.thumbnail)}" alt="${esc(p.title)} 썸네일"${i < 2 ? ' fetchpriority="high"' : ' loading="lazy"'}>` : ''}
            <div class="post-card-content">
                ${p.series_name ? `<span class="post-card-series">${esc(p.series_name)}</span>` : ''}
                <div class="post-card-title">${esc(p.title)}</div>
                <div class="post-card-desc">${esc(p.short_description || summarize(p, 150)).replace(/\*\*(.+?)\*\*/g, '<b>$1</b>')}</div>
                <div class="post-card-footer"><div class="post-card-tags">${(p.tags || []).map(t => `<span class="post-card-tag">${esc(t)}</span>`).join('')}</div></div>
            </div>
        </a>`).join('\n')}
        <!-- STATIC-CARDS:END -->`;
  // 목록 데이터도 심어둔다: 워커 API 는 콜드 스타트 때 10초 넘게 걸려 필터·페이지네이션이 늦게 떴음
  const listData = posts.map(({ id, title, slug, short_description, thumbnail, tags, display_date, series_name }) =>
    ({ id, title, slug, short_description, thumbnail, tags, display_date, series_name }));
  const dataTag = `<!-- POSTS-DATA:START -->
    <script id="postsData" type="application/json">${JSON.stringify(listData).replace(/</g, '\\u003c')}</script>
    <!-- POSTS-DATA:END -->`;
  await writeFile(indexPath, index
    .replace(/<!-- POSTS-DATA:START -->[\s\S]*?<!-- POSTS-DATA:END -->/, () => dataTag)
    .replace(/<!-- STATIC-POSTS:START -->[\s\S]*?<!-- STATIC-POSTS:END -->/, links)
    .replace(/<!-- STATIC-CARDS:START -->[\s\S]*?<!-- STATIC-CARDS:END -->/, cards));

  await writeFile(join(ROOT, 'blog', 'sitemap.xml'), renderSitemap(posts));
  await writeFile(join(ROOT, 'blog', 'rss.xml'), renderRss(posts));
  // 홈 첫 방문 대화상자용 최신 글 요약 (rss.xml 전체를 받지 않게)
  const latest = posts[0];
  await writeFile(join(ROOT, 'blog', 'latest.json'), JSON.stringify(latest ? { title: latest.title, slug: latest.slug, date: kstYmd(latest.display_date) } : {}) + '\n');
  await writeFile(join(ROOT, 'sitemap-pages.xml'), await renderPagesSitemap());
  console.log(`${posts.length}개 글 빌드 완료`);
}

main().catch(err => { console.error(err); process.exit(1); });
