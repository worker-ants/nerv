// E01-S02 수용 기준의 실증.
//
//   WHEN REST 컨트롤러와 MCP 게이트웨이가 같은 도메인 동작을 호출하면,
//   THE SYSTEM SHALL 동일 서비스 인스턴스를 거쳐 게이트 판정을 단일화한다 (D-05)
//
// "같은 클래스를 쓴다"가 아니라 **같은 인스턴스**여야 판정이 하나다. 그래서 참조 동일성을
// 본다(toBe). 표면이 늘어날 때(E03·E05) 이 테스트가 그대로 회귀 방어선이 된다.

import { Test } from '@nestjs/testing';

// DatabaseModule 은 기동 시 DATABASE_URL 을 요구한다(오설정으로 뜨는 것보다 안 뜨는 게 낫다).
// 이 스위트는 모듈 그래프와 라우팅만 보고 **질의를 한 번도 하지 않으므로** 더미 값으로 충분하다 —
// pg.Pool 은 첫 질의 전까지 접속하지 않는다. 실제 DB 검증은 L2 소관이다(codebase.md §4.3).
process.env['DATABASE_URL'] ??= 'postgres://nerv:nerv@127.0.0.1:5432/nerv_l1_no_connect';

import type { TestingModule } from '@nestjs/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AppModule, WorkerAppModule } from './app.module.js';
import { ToolRegistry } from './mcp/tool-registry.js';
import { SessionController } from './modules/session/session.controller.js';
import { IngestController } from './modules/session/ingest.controller.js';
import { SessionService } from './modules/session/session.service.js';
import { SessionTools } from './modules/session/session.tools.js';
import { SpecController } from './modules/spec/spec.controller.js';
import { SpecService } from './modules/spec/spec.service.js';
import { SpecTools } from './modules/spec/spec.tools.js';
import { TaskController } from './modules/task/task.controller.js';
import { TaskService } from './modules/task/task.service.js';
import { TaskTools } from './modules/task/task.tools.js';
import { WsGateway } from './modules/event/ws.gateway.js';
import { SseController } from './modules/event/sse.controller.js';
import { EventService } from './modules/event/event.service.js';
import { FanoutService } from './modules/event/fanout.service.js';
import { AuthService } from './modules/auth/auth.service.js';
import { LeaseReaperJob } from './worker/jobs/lease-reaper.job.js';
import { SessionStaleJob } from './worker/jobs/session-stale.job.js';
import { McpController } from './mcp/mcp.controller.js';
import { ClaimService } from './modules/task/claim.service.js';
import { createWorker } from './worker.js';

/** private 로 주입된 의존을 참조 동일성 비교용으로만 꺼낸다. */
function injected<T>(host: object, key: string): T {
  return (host as unknown as Record<string, T>)[key] as T;
}

describe('AppModule — D-05 표면 5종의 도메인 서비스 공유', () => {
  let app: TestingModule;

  beforeAll(async () => {
    app = await Test.createTestingModule({ imports: [AppModule] }).compile();
    await app.init();
  });

  it('REST 컨트롤러와 MCP 도구가 같은 SpecService 인스턴스를 받는다', () => {
    const service = app.get(SpecService);
    expect(injected(app.get(SpecController), 'specs')).toBe(service);
    expect(injected(app.get(SpecTools), 'specs')).toBe(service);
  });

  it('REST 컨트롤러와 MCP 도구가 같은 TaskService 인스턴스를 받는다', () => {
    const service = app.get(TaskService);
    expect(injected(app.get(TaskController), 'tasks')).toBe(service);
    expect(injected(app.get(TaskTools), 'tasks')).toBe(service);
  });

  it('REST · MCP · ingest 세 표면이 같은 SessionService 인스턴스를 받는다', () => {
    const service = app.get(SessionService);
    expect(injected(app.get(SessionController), 'sessions')).toBe(service);
    expect(injected(app.get(SessionTools), 'sessions')).toBe(service);
    expect(injected(app.get(IngestController), 'sessions')).toBe(service);
  });

  it('WS 게이트웨이와 SSE 컨트롤러가 같은 FanoutService 를 받는다 — 룸 계산이 한 곳이다', () => {
    // 두 실시간 표면이 같은 팬아웃을 쓴다는 것이 D-05 의 실시간 축이다. 각자 구독을 만들면
    // 룸 계산·상한 판정이 표면마다 갈라지고, 그때부터 "WS 로는 오는데 SSE 로는 안 오는" 버그가 생긴다.
    const fanout = app.get(FanoutService);
    expect(injected(app.get(SseController), 'fanout')).toBe(fanout);
    expect(injected(app.get(WsGateway), 'fanout')).toBe(fanout);
  });

  it('WS 게이트웨이는 멤버십 판정을 AuthService 에 묻는다 — 표면이 직접 판정하지 않는다', () => {
    expect(injected(app.get(WsGateway), 'auth')).toBe(app.get(AuthService));
  });

  it('도메인 서비스 전부가 같은 EventService 를 받는다 — 이벤트 적재가 한 경로다', () => {
    const events = app.get(EventService);
    expect(injected(app.get(SpecService), 'events')).toBe(events);
    expect(injected(app.get(TaskService), 'events')).toBe(events);
    expect(injected(app.get(SessionService), 'events')).toBe(events);
  });
});

describe('ToolRegistry — modules/**/*.tools.ts 수집', () => {
  let app: TestingModule;

  beforeAll(async () => {
    app = await Test.createTestingModule({ imports: [AppModule] }).compile();
    await app.init();
  });

  it('MVP 24종 + P2 8종을 수집한다 (P0 8 · P1 16 · P2 8)', () => {
    const registry = app.get(ToolRegistry);
    // **Phase 별로 센다.** 총계만 보면 "MVP 가 몇 종"이라는 사실이 수 안에서 사라지고,
    // 다음에 Phase 3 도구가 들어올 때 무엇이 늘었는지 이 테스트가 답하지 못한다.
    //
    // 2026-08-30 — P1 이 8 → 11(`nerv_task_get`·`create`·`list`: 에이전트는 자기가 클레임할
    // 다음 것만 볼 수 있었다). 2026-09-01 — 12(`nerv_spec_attach`: 디자인 시안을 문서에
    // 매다는 길이 없었다). MVP 약속도 16 → 20 으로 함께 고쳤다(4.1 §4.2).
    // 2026-09-04 — P1 이 13(`nerv_spec_attachment_read`: 올릴 수는 있는데 되읽을 길이 없어
    // 실사용 에이전트가 "이 배포에는 첨부를 확인할 경로가 없다" 고 결론지었다).
    // 2026-09-05 — 14(`nerv_question_cancel`: `cancelled` 는 열거에 있었는데 만드는 경로가
    // 없었다. **답이 필요 없어진 것을 아는 쪽은 물어본 쪽뿐**이라 세션에 길이 필요하다).
    // 2026-09-28 — 15(`nerv_spec_attachment_hide`: 시안을 바꾼 에이전트가 옛 시안을 치울 수
    // 없어 두 시안이 나란히 남았다. 내리기만 하고 파일을 지우는 것은 사람이 한다 — A4).
    // 2026-09-28 — P2 가 3(`nerv_finding_list`: 제출 응답의 이월 발견을 50건으로 자르면서, 나머지를
    // 에이전트가 읽을 길을 뒀다 — 사람 결정 D4 · REQ-API-242).
    // 2026-10-11 — P1 이 16(`nerv_spec_approve`: admin · planner 가 세션에서 대답한 승인을 전한다.
    // A3 이라 호출마다 사람에게 묻는다 — 사람 결정 · REQ-API-291).
    // 2026-12-24 — P2 가 8(세션에서 사람이 대답한 결정 · 답 · 제목 다섯 — 사람 결정 · REQ-API-361~364).
    expect(registry.list().filter((t) => t.phase === 'P0')).toHaveLength(8);
    expect(registry.list().filter((t) => t.phase === 'P1')).toHaveLength(16);
    expect(registry.list().filter((t) => t.phase === 'P2')).toHaveLength(8);
    expect(registry.size).toBe(32);
  });

  it('P0 8종의 이름이 카탈로그와 일치한다', () => {
    const registry = app.get(ToolRegistry);
    const p0 = registry
      .list()
      .filter((t) => t.phase === 'P0')
      .map((t) => t.name)
      .sort();
    expect(p0).toEqual([
      'nerv_bootstrap',
      'nerv_spec_get',
      'nerv_spec_search',
      'nerv_spec_tree',
      'nerv_task_claim',
      'nerv_task_heartbeat',
      'nerv_task_next',
      'nerv_task_release',
    ]);
  });

  it('리뷰 도구 2종은 P2 로 표시된다 (2026-08-23 착수 — scope.md §5)', () => {
    const registry = app.get(ToolRegistry);
    // 카탈로그에 들어왔다는 것과 MVP 라는 것은 다르다 — phase 가 그 구분을 나른다.
    expect(registry.get('nerv_review_submit')?.phase).toBe('P2');
    expect(registry.get('nerv_finding_resolve')?.phase).toBe('P2');
    expect(registry.get('nerv_review_submit')?.scope).toBe('review:submit');
    expect(registry.get('nerv_finding_resolve')?.scope).toBe('review:resolve');
  });
});

describe('WorkerAppModule — REQ-CB-005 · 워커는 HTTP 를 열지 않는다', () => {
  let worker: TestingModule;

  beforeAll(async () => {
    worker = await Test.createTestingModule({ imports: [WorkerAppModule] }).compile();
    await worker.init();
  });

  afterAll(async () => {
    await worker.close();
  });

  it('MCP 표면은 워커 루트에 없다', () => {
    // 도메인 모듈을 import 하는 이상 그 모듈의 컨트롤러 클래스는 컨테이너에 들어온다.
    // REQ-CB-005 가 막는 것은 그것이 아니라 **HTTP 리스너**이고, 그 보증은 아래 createWorker
    // 테스트가 한다. 여기서는 워커가 API 전용 표면(MCP)까지 끌고 오지는 않음을 확인한다.
    expect(() => worker.get(McpController, { strict: false })).toThrow();
  });

  it('createWorker 는 HTTP 리스너가 없는 애플리케이션 컨텍스트를 만든다', async () => {
    const ctx = await createWorker();
    // INestApplication 이면 listen/getHttpServer 를 갖는다 — 컨텍스트에는 없어야 한다.
    expect('listen' in ctx).toBe(false);
    expect('getHttpServer' in ctx).toBe(false);
    await ctx.close();
  });

  it('잡도 도메인 서비스를 DI 로 받는다 — 회수 규칙이 API 와 두 벌이 되지 않는다', () => {
    const claims = worker.get(ClaimService, { strict: false });
    expect(injected(worker.get(LeaseReaperJob, { strict: false }), 'claims')).toBe(claims);

    const sessions = worker.get(SessionService, { strict: false });
    expect(injected(worker.get(SessionStaleJob, { strict: false }), 'sessions')).toBe(sessions);
  });
});
