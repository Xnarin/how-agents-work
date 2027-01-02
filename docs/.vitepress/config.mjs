import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { withMermaid } from 'vitepress-plugin-mermaid';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..', '..');
const taxonomy = JSON.parse(fs.readFileSync(path.join(ROOT, 'config', 'taxonomy.json'), 'utf8'));
const reposConfig = JSON.parse(fs.readFileSync(path.join(ROOT, 'config', 'repos.json'), 'utf8'));

function getDocTitle(filePath, fallback) {
  if (!fs.existsSync(filePath)) return fallback;
  const text = fs.readFileSync(filePath, 'utf8');
  const m = text.match(/^title:\s*"([^"]+)"/m);
  return m ? m[1] : fallback;
}

function buildKoSidebar() {
  return [
    {
      text: '시작하기',
      items: [
        { text: '전체 목차', link: '/README' },
        { text: '장애 해결 & 회귀 테스트 (Troubleshoot)', link: '/troubleshoot' },
        { text: 'Interactive Chaos Lab (시뮬레이터)', link: '/chaos-lab' },
        { text: 'Case Study #1: 스트리밍·도구 안정성 Lab', link: '/case-studies/01-stream-tool-reliability' },
        { text: 'Case Study #1 학습·면접 가이드 (12 CS 개념)', link: '/case-studies/01-stream-tool-reliability-study-guide' },
        { text: 'Case Study #2: 45 PR 코드 리뷰 스킬 평가', link: '/case-studies/02-review-evaluation' },
        { text: 'Case Study #3: 정적 리뷰 종료 & 사후 감사', link: '/case-studies/03-static-review-sunset-and-audit' },
        { text: 'Case Study #4: 구현 시점 가드 파일럿 (Phase 4A)', link: '/case-studies/04-build-time-guard-pilot' },
        { text: 'Case Study #5: 멀티턴 Skill 실사용 PoC (v1/v2)', link: '/case-studies/05-multiturn-skill-poc' },
        { text: 'Case Study #6: Agent 테스트 스킬 효과 검증', link: '/case-studies/06-skill-value-falsification' },
        { text: 'Review 모드 실전 데모', link: '/review-demo' },
        { text: 'Skill 벤치마크 & Ablation', link: '/benchmark' },
      ],
    },
    {
      text: '19개 챕터 (41개 실전 문제)',
      collapsed: false,
      items: taxonomy.chapters.map((ch) => ({
        text: `Ch.${ch.id} ${ch.title}`,
        collapsed: true,
        items: ch.problems.map((p) => ({
          text: `${p.id} ${p.title}`,
          link: `/chapters/${ch.slug}/${p.slug}`,
        })),
      })),
    },
    {
      text: '실전 플레이북 & 코드 레시피 (19)',
      collapsed: true,
      items: taxonomy.chapters.map((ch) => ({
        text: `Ch.${ch.id} ${ch.title}`,
        link: `/playbooks/${ch.slug}`,
      })),
    },
    {
      text: '기술 면접 100문 100답',
      collapsed: true,
      items: [
        { text: '면접 가이드 홈', link: '/interview/README' },
        { text: 'Part 1. Context, Memory & Planning', link: '/interview/01-context-memory-planning' },
        { text: 'Part 2. Tools, Recovery, Loop & State', link: '/interview/02-tools-recovery-loop-state' },
        { text: 'Part 3. Multi-Agent, HITL, RAG & Security', link: '/interview/03-multiagent-hitl-rag-security' },
        { text: 'Part 4. Eval, Obs, Cost & Reliability', link: '/interview/04-eval-obs-cost-concurrency-reliability' },
      ],
    },
    {
      text: `오픈소스 아키텍처 카드 (${reposConfig.repos.length})`,
      collapsed: true,
      items: reposConfig.repos.map((r) => ({
        text: `${r.name} (${r.category})`,
        link: `/repos/${r.id}`,
      })),
    },
  ];
}

function buildEnSidebar() {
  return [
    {
      text: 'Overview',
      items: [
        { text: 'Table of Contents', link: '/en/README' },
        { text: 'Troubleshoot & Regression Tests (KO)', link: '/troubleshoot' },
        { text: 'Interactive Chaos Lab (KO)', link: '/chaos-lab' },
        { text: 'Case Study #1: Stream & Tool Reliability Lab', link: '/case-studies/01-stream-tool-reliability' },
        { text: 'Case Study #1 Study & Interview Guide (KO)', link: '/case-studies/01-stream-tool-reliability-study-guide' },
        { text: 'Case Study #2: 45-PR Code Review Evaluation (KO)', link: '/case-studies/02-review-evaluation' },
        { text: 'Case Study #3: Static Review Sunset & Audit (KO)', link: '/case-studies/03-static-review-sunset-and-audit' },
        { text: 'Case Study #4: Build-Time Guard Pilot (KO)', link: '/case-studies/04-build-time-guard-pilot' },
        { text: 'Case Study #5: Multi-Turn Skill PoC (KO)', link: '/case-studies/05-multiturn-skill-poc' },
        { text: 'Case Study #6: Agent Test Skill Value (KO)', link: '/case-studies/06-skill-value-falsification' },
        { text: 'Review Mode Live Demo', link: '/review-demo' },
        { text: 'Skill Benchmark & Ablation', link: '/benchmark' },
      ],
    },
    {
      text: '19 Chapters (41 Production Problems)',
      collapsed: false,
      items: taxonomy.chapters.map((ch) => ({
        text: `Ch.${ch.id} ${ch.title}`,
        collapsed: true,
        items: ch.problems.map((p) => {
          const enPath = path.join(ROOT, 'docs', 'en', 'chapters', ch.slug, `${p.slug}.md`);
          const title = getDocTitle(enPath, p.title);
          return {
            text: `${p.id} ${title}`,
            link: `/en/chapters/${ch.slug}/${p.slug}`,
          };
        }),
      })),
    },
    {
      text: 'Playbooks & Code Recipes (19)',
      collapsed: true,
      items: taxonomy.chapters.map((ch) => ({
        text: `Ch.${ch.id} ${ch.title}`,
        link: `/playbooks/${ch.slug}`,
      })),
    },
  ];
}

export default withMermaid({
  title: 'How Agents Work',
  description: 'Dissecting 34 production open-source AI agent codebases & PRs — 19 chapters, 41 problems, 100 interview Q&As & 5-mode architecture review skill',
  base: process.env.VITEPRESS_BASE || '/',
  ignoreDeadLinks: true,
  cleanUrls: true,
  head: [
    ['link', { rel: 'preconnect', href: 'https://cdn.jsdelivr.net', crossorigin: '' }],
    ['link', { rel: 'preconnect', href: 'https://fonts.googleapis.com' }],
    ['link', { rel: 'preconnect', href: 'https://fonts.gstatic.com', crossorigin: '' }],
    [
      'link',
      {
        rel: 'stylesheet',
        href: 'https://cdn.jsdelivr.net/gh/orioncactus/pretendard@v1.3.9/dist/web/variable/pretendardvariable-dynamic-subset.min.css',
      },
    ],
    [
      'link',
      {
        rel: 'stylesheet',
        href: 'https://fonts.googleapis.com/css2?family=JetBrains+Mono:wght@400;500;600&display=swap',
      },
    ],
    ['meta', { property: 'og:type', content: 'website' }],
    ['meta', { property: 'og:title', content: 'How Agents Work — 34 Open-Source AI Agent Codebases & Review Skill' }],
    ['meta', { property: 'og:description', content: '19 Chapters · 41 Problems (EN/KO) · 100 Interview Q&As · 2,629 Path/Line-Checked Links · 5-Mode Architecture Review Skill' }],
    ['meta', { property: 'og:image', content: 'https://xnarin.github.io/how-agents-work/banner.jpg' }],
    ['meta', { name: 'twitter:card', content: 'summary_large_image' }],
    ['meta', { name: 'twitter:image', content: 'https://xnarin.github.io/how-agents-work/banner.jpg' }],
  ],
  mermaid: {
    theme: 'neutral',
    fontFamily: "'Pretendard Variable', 'Inter', sans-serif",
  },
  markdown: {
    html: false,
    theme: {
      light: 'github-light',
      dark: 'github-dark-dimmed',
    },
  },
  themeConfig: {
    socialLinks: [
      { icon: 'github', link: 'https://github.com/Xnarin/how-agents-work' },
    ],
    search: {
      provider: 'local',
      options: {
        translations: {
          button: {
            buttonText: '문서 검색',
            buttonAriaLabel: '문서 검색',
          },
          modal: {
            noResultsText: '검색 결과가 없습니다',
            resetButtonTitle: '검색어 초기화',
            footer: {
              selectText: '이동',
              navigateText: '탐색',
              closeText: '닫기',
            },
          },
        },
        locales: {
          en: {
            translations: {
              button: {
                buttonText: 'Search docs',
                buttonAriaLabel: 'Search docs',
              },
              modal: {
                noResultsText: 'No results found',
                resetButtonTitle: 'Clear query',
                footer: {
                  selectText: 'to select',
                  navigateText: 'to navigate',
                  closeText: 'to close',
                },
              },
            },
          },
        },
      },
    },
    outline: {
      level: [2, 3],
    },
  },
  locales: {
    root: {
      label: '한국어',
      lang: 'ko-KR',
      themeConfig: {
        nav: [
          { text: '장애 해결', link: '/troubleshoot' },
          { text: 'Chaos Lab', link: '/chaos-lab' },
          { text: '교과서 (19 Ch)', link: '/chapters/01-context-engineering/01-tool-output-bloat' },
          { text: '플레이북', link: '/playbooks/01-context-engineering' },
          { text: '면접 100선', link: '/interview/README' },
        ],
        sidebar: buildKoSidebar(),
      },
    },
    en: {
      label: 'English',
      lang: 'en-US',
      link: '/en/',
      themeConfig: {
        nav: [
          { text: 'Troubleshoot', link: '/troubleshoot' },
          { text: 'Chaos Lab', link: '/chaos-lab' },
          { text: 'Textbook (19 Ch)', link: '/en/chapters/01-context-engineering/01-tool-output-bloat' },
          { text: 'Playbooks', link: '/playbooks/01-context-engineering' },
          { text: '34 Repos', link: '/repos/opencode' },
        ],
        sidebar: buildEnSidebar(),
      },
    },
  },
});
