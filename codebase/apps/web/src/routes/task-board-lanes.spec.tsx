// S4 작업 보드의 레인 구성 — screens.md §2.5 정본.
//
// 보드가 전량을 한 번에 받아 화면에서 갈랐던 때가 있었다: clemvion 실측 487건 · 229 KB,
// 그 중 done 이 419건(86%)이었다(2026-08-23). 정본은 원래 `done(7d)` 창과
// "backlog 는 필터" 를 말하고 있었고, 코드가 그것을 구현하지 않았을 뿐이다.

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { RouterProvider, createMemoryHistory, createRouter } from '@tanstack/react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LocaleProvider } from '../lib/i18n.js';
import { RealtimeProvider } from '../lib/realtime.js';
import { routeTree } from '../routeTree.gen';

vi.mock('socket.io-client', () => ({
  io: () => ({
    on: () => undefined,
    onAny: () => undefined,
    emit: () => undefined,
    close: () => undefined,
  }),
}));

/** 레인별로 무엇을 요청했는지 기록한다 — 요청 자체가 검사 대상이다 */
let asked: string[] = [];

/** blocked 카드에 실릴 사유 — 검사마다 갈아 끼운다 */
let blockedReason = 'awaiting_answer';

function task(id: string, status: string): Record<string, unknown> {
  return {
    id,
    key: `CLV-T-${id}`,
    title: `작업 ${id}`,
    status,
    priority: 'P2',
    delegation_complete: true,
    ...(status === 'blocked' ? { blocked_reason: blockedReason } : {}),
  };
}

beforeEach(() => {
  asked = [];
  blockedReason = 'awaiting_answer';
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      const u = String(url);
      if (u.includes('/tasks?')) {
        asked.push(u);
        const status = new URL(u, 'http://x').searchParams.get('status') ?? '';
        // blocked 는 한 건 — 접이식 레인이 뜨는지 보려면 비어 있으면 안 된다
        const n = status === 'blocked' ? 1 : status === 'done' ? 2 : 1;
        return {
          ok: true,
          status: 200,
          json: async () => ({
            items: Array.from({ length: n }, (_, i) => task(`${status}-${i}`, status)),
            next_cursor: status === 'done' ? 'more' : null,
            // 서버가 센 총수 — done 은 받은 카드(2)보다 많다(REQ-API-365)
            total: status === 'done' ? 47 : n,
          }),
        };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({ id: 'p1', items: [], memberships: [], count: 0, summary: {} }),
      };
    }),
  );
});
afterEach(() => {
  vi.unstubAllGlobals();
  cleanup();
});

async function renderBoard() {
  const router = createRouter({
    routeTree,
    history: createMemoryHistory({ initialEntries: ['/p/clemvion/tasks'] }),
  });
  render(
    <LocaleProvider locale="ko">
      <QueryClientProvider
        client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
      >
        <RealtimeProvider>
          <RouterProvider router={router as never} />
        </RealtimeProvider>
      </QueryClientProvider>
    </LocaleProvider>,
  );
  await screen.findByTestId('column-ready');
}

const laneOf = (u: string): string => new URL(u, 'http://x').searchParams.get('status') ?? '';

describe('레인 구성 (§2.5)', () => {
  it('정본의 5레인을 그린다', async () => {
    await renderBoard();
    for (const lane of ['ready', 'claimed', 'in_progress', 'in_review', 'done']) {
      expect(screen.getByTestId(`column-${lane}`)).toBeTruthy();
    }
  });

  it('레인마다 따로 요청한다 — 한 목록을 받아 화면에서 가르지 않는다', async () => {
    await renderBoard();
    await waitFor(() => expect(asked.length).toBeGreaterThanOrEqual(5));
    // 상태 없는 전량 조회가 섞여 있으면 안 된다 — 그것이 229 KB 를 만들던 요청이다
    expect(asked.filter((u) => laneOf(u) === '')).toEqual([]);
  });

  // 기본이 꺼짐이던 시절에는 방금 만든 Task(생성은 언제나 backlog · FR-05)가 어느
  // 레인에도 없어 "티켓이 안 보인다"가 됐다 — 2026-09-08 에 기본을 켜짐으로 뒤집었다.
  it('backlog 레인은 기본으로 보이고, 토글을 꺼야 사라진다', async () => {
    await renderBoard();
    expect(screen.getByTestId('column-backlog')).toBeTruthy();
    fireEvent.click(screen.getByTestId('filter-backlog'));
    await waitFor(() => expect(screen.queryByTestId('column-backlog')).toBeNull());
  });

  it('보관 토글은 done 레인에만 `include_archived` 를 싣는다', async () => {
    await renderBoard();
    await waitFor(() => expect(asked.length).toBeGreaterThanOrEqual(5));
    expect(asked.filter((u) => u.includes('include_archived'))).toEqual([]);

    fireEvent.click(screen.getByTestId('filter-archived'));
    await waitFor(() => expect(asked.some((u) => u.includes('include_archived'))).toBe(true));
    // 다른 레인까지 창을 열면 쿼리 키만 갈라지고 얻는 것이 없다
    for (const u of asked.filter((x) => x.includes('include_archived'))) {
      expect(laneOf(u)).toBe('done');
    }
  });

  it('레인의 건수는 받은 카드 수가 아니라 총수다 (REQ-WEB-344)', async () => {
    await renderBoard();
    // 받은 카드는 둘인데 레인에는 47건이 있다 — "2+" 는 몇 건인지 알려 주지 못했다
    await waitFor(() =>
      expect(screen.getByTestId('lane-toggle-done').textContent).toMatch(/완료47▾$/),
    );
    // 남은 수도 총수에서 센다 — 받지 않은 45건이 빠지지 않는다
    expect(screen.getByTestId('lane-more-done').textContent).toBe('+45개 더');
  });

  it('blocked 는 **가로줄의 한 레인**이다 — 아래에 두면 스크롤해야 닿는다', async () => {
    await renderBoard();
    // 정본은 원래 "하단 blocked 접이식 레인"이었는데 뒤집었다(2026-08-23, 사람 판단):
    // 막힌 일은 보드를 다 지나 스크롤해야 보이는 각주가 아니라 가장 먼저 보여야 하는 것이다.
    expect(screen.getByTestId('column-blocked')).toBeTruthy();
    expect(screen.queryByTestId('lane-blocked')).toBeNull();
    expect(screen.queryByTestId('blocked-toggle')).toBeNull();
  });

  it('막힘이 맨 앞이다 — 흐름보다 먼저 풀어야 할 것이기 때문', async () => {
    await renderBoard();
    // 흐름 끝(6번째)에 두면 1440px 화면에서도 잘려 "있긴 한데 안 보인다"가 된다.
    // `backlog` 는 흐름 밖의 필터 레인이라 그 앞에 선다(REQ-WEB-155 로 기본이 켜짐이 됐다) —
    // **흐름 안에서** 맨 앞인 것이 `blocked` 라는 것이 이 검사가 지키는 것이다.
    const order = screen
      .getAllByTestId(/^column-/)
      .map((n) => n.dataset['testid']?.replace('column-', ''));
    expect(order).toEqual([
      'backlog',
      'blocked',
      'ready',
      'claimed',
      'in_progress',
      'in_review',
      'done',
    ]);
  });
});

// 2026-09-07 — 카드가 `awaiting_answer` 를 **그대로** 찍고 있었다. 그것은 어휘의 값이지
// 읽으라고 만든 문장이 아니다. 라벨은 처음부터 카탈로그에 있었고(`blocked.*`), 카드가
// 그것을 쓰지 않았을 뿐이다.
describe('막힘 사유는 사람 말이다 (REQ-WEB-143)', () => {
  it('어휘 안의 값은 라벨로 — 식별자가 카드에 남지 않는다', async () => {
    await renderBoard();
    const card = await screen.findByTestId('card-blocked-reason');
    expect(card.textContent).toBe('답변 대기');
    expect(screen.queryByText('awaiting_answer')).toBeNull();
  });

  it('어휘 밖의 값은 **원문 그대로** — 키 문자열이 화면에 새지 않는다', async () => {
    blockedReason = '외주 답신 대기';
    await renderBoard();
    const card = await screen.findByTestId('card-blocked-reason');
    expect(card.textContent).toBe('외주 답신 대기');
    expect(document.body.textContent).not.toContain('blocked.');
  });
});

// 2026-10-23 — 레인 일곱 칸이 화면 폭을 넘어도 그 사실을 알 단서가 없었다(사람 보고). jsdom 은 배치를 계산하지
// 않으므로 레인 치수를 268px · 간격 20px · 보이는 폭 1000px 로 정해 두고, 보드가 레인을 세고 단추를 연결했는지만
// 본다. 어느 레인이 가려졌는지의 계산은 `features/task-board/lane-nav.spec.ts` 가 본다.
describe('넘친 레인 알리기 (REQ-WEB-340)', () => {
  const stubs: [object, string][] = [];
  const stub = (proto: object, name: string, get: (el: HTMLElement) => number): void => {
    Object.defineProperty(proto, name, {
      configurable: true,
      get(this: HTMLElement) {
        return get(this);
      },
    });
    stubs.push([proto, name]);
  };
  const laneIndex = (el: HTMLElement): number =>
    Array.from(el.parentElement?.children ?? [])
      .filter((c) => c instanceof HTMLElement && c.dataset['lane'] !== undefined)
      .indexOf(el);
  const isScroller = (el: HTMLElement): boolean => el.dataset['testid'] === 'board-lanes';
  let scrolled: ScrollToOptions[] = [];

  beforeEach(() => {
    scrolled = [];
    stub(HTMLElement.prototype, 'offsetLeft', (el) =>
      el.dataset['lane'] === undefined ? 0 : laneIndex(el) * 288,
    );
    stub(HTMLElement.prototype, 'offsetWidth', (el) =>
      el.dataset['lane'] === undefined ? 0 : 268,
    );
    stub(HTMLElement.prototype, 'clientWidth', (el) => (isScroller(el) ? 1000 : 0));
    stub(HTMLElement.prototype, 'scrollWidth', (el) =>
      isScroller(el) ? el.querySelectorAll(':scope > [data-lane]').length * 288 - 20 : 0,
    );
    (HTMLElement.prototype as { scrollTo?: unknown }).scrollTo = function (o: ScrollToOptions) {
      scrolled.push(o);
    };
  });
  afterEach(() => {
    for (const [proto, name] of stubs.splice(0)) delete (proto as Record<string, unknown>)[name];
    delete (HTMLElement.prototype as { scrollTo?: unknown }).scrollTo;
  });

  it('오른쪽에 가려진 레인이 있으면 단추가 그 이름을 읽고, 왼쪽 단추는 없다', async () => {
    await renderBoard();
    const after = await screen.findByTestId('lane-nav-after');
    expect(after.getAttribute('aria-label')).toBe(
      '오른쪽 레인으로 이동. 가려진 레인: 맡음, 진행 중, 검토 중, 완료',
    );
    expect(screen.queryByTestId('lane-nav-before')).toBeNull();
  });

  it('단추를 누르면 레인 하나만큼 민다 — 맡음이 흐림 밖으로 온전히 들어온다', async () => {
    await renderBoard();
    fireEvent.click(await screen.findByTestId('lane-nav-after'));
    expect(scrolled.map((o) => o.left)).toEqual([864 + 268 - 1000 + 40]);
  });
});
