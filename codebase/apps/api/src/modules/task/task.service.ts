// Task 도메인 서비스 — 상태 전이 · 위임 명세 · 클레임 조율
// 메서드 이름은 docs/04-mvp/api.md §4 대응표의 "내부 서비스 메서드" 열과 1:1 이다.
// REST 컨트롤러와 MCP 도구가 이 클래스의 같은 인스턴스를 거친다(D-05) — 판정은 여기 한 곳이다.

import { createHash } from 'node:crypto';
import { Injectable, Logger } from '@nestjs/common';
import {
  TASK_ARCHIVE_NOTE_MAX,
  TASK_ARCHIVE_REASONS,
  TASK_ARCHIVE_REPLACED_REASONS,
  AWAITING_REF_MAX,
  AWAITING_REFS_MAX,
  CLAIM_AWAITING_KINDS,
  CLAIM_RELEASE_INPUTS,
  CODE_EVIDENCE_KINDS,
  CODE_REVIEW_KINDS,
  evidenceKind,
  LEASE_TTL_SECONDS,
  msg,
  NERV_ERROR,
  NERV_EVENT,
  newId,
  BLOCKED_REASONS,
  checkEvidenceLocator,
  normalizeEvidenceNote,
  EVIDENCE_NOTE_MAX,
  effectiveGatePolicy,
  FAILOPEN_GATE,
  STALE_REVIEW_REASON,
  DELEGATION_PLACEHOLDER_TEXTS,
  isDelegationFilled,
  PLAN_APPROVAL_SIBLINGS,
  TASK_LEASE_BOUND_TARGETS,
  TASK_RECLAIMABLE_STATUSES,
  TASK_TRANSITION_TARGETS,
  TASK_DONE_WINDOW_DAYS,
  TASK_QUERY_MAX,
  taskPriority,
  taskStatus,
  text,
} from '@nerv/schema';
import type {
  DoneGateCheck,
  DoneGateFailopenReason,
  DoneGateResult,
  StaleReviewReason,
} from '@nerv/schema';
import {
  cursorId,
  cursorTimestamp,
  decodeCursor,
  encodeCursor,
  pageLimit,
} from '../../common/cursor.js';
import { displayKey, policyFingerprint } from '@nerv/schema/keys';
import { sql } from 'drizzle-orm';
import type { SQL } from 'drizzle-orm';
import { entityRef } from '../../common/entity-ref.js';
import { InjectDb, toDate } from '../../common/database.module.js';
import type { NervDb } from '../../common/database.module.js';

/** 트랜잭션 핸들 — spec.service.ts 와 같은 방식으로 유도한다 */
type Tx = Parameters<Parameters<NervDb['transaction']>[0]>[0];
import { NervError } from '../../common/nerv-exception.filter.js';
import { assertVocab } from '../../common/query-vocab.js';
import { sqlArray } from '../../common/sql-array.js';
import { EventService } from '../event/event.service.js';
import { QuestionService } from '../approval/question.service.js';
import { ApprovalService } from '../approval/approval.service.js';
import { recomputeImplStatus } from '../spec/impl-status.js';
import { resolveRequirementRef } from '../spec/requirement-ref.js';
import { roundVerdicts } from '../review/review-gate.js';
import {
  isCommitSha,
  latestRoundHeads,
  latestTaskCommit,
  sameCommitSql,
} from '../review/commit-scope.js';
import { SessionService } from '../session/session.service.js';
import { ClaimService } from './claim.service.js';
import { FailopenService } from './failopen.service.js';
import type { ClaimScope, Overlap } from './claim.service.js';

/**
 * 작업의 최신 커밋을 본 리뷰가 없어 **다시 리뷰받아야 하는** 리뷰 조건 하나(2026-10-15 · REQ-API-314) — done 거부의
 * `details.stale_reviews`. `kind` 는 종류 목록 조건이면 그 종류, 종류 무관 조건(`review_coverage: true`)이면 `null` 이다.
 */
export interface StaleReview {
  kind: string | null;
  /** 작업의 최신 커밋 — 이 커밋을 리뷰받아야 한다 */
  head_sha: string;
  /** 그 조건의 가장 최근 라운드가 본 것 — 받은 값 그대로다(`not_a_commit` 이면 커밋 SHA 가 아닌 글자) */
  reviewed_sha: string;
  /** `newer_commit` — 리뷰 뒤에 새 커밋이 왔다 · `not_a_commit` — 리뷰가 본 것이 커밋 SHA 가 아니다(규칙 전의 라운드) */
  reason: StaleReviewReason;
}

/** 커밋 신선도를 판정하지 못하고 넘긴 것 — `gate.failopen` 의 `error` · `kinds`(종류 무관 조건이면 빈 목록) */
interface DoneGateFailopen {
  error: DoneGateFailopenReason;
  kinds: string[];
}

/** 리뷰 조건 하나의 판정 — done 게이트가 `missing` · 감사 · 거부 상세에 그대로 옮긴다 */
interface ReviewJudgement {
  missing: string[];
  uncoveredKinds: string[];
  stale: StaleReview[];
  checks: DoneGateCheck[];
  waiverUsed: boolean;
  failopen: DoneGateFailopen | null;
}

/** 사람에게 보이는 문장 속 커밋 — 짧은 SHA 다(상세에는 받은 값 그대로 준다) */
function shortSha(sha: string): string {
  return isCommitSha(sha) ? sha.slice(0, 7) : sha;
}

/** 클레임을 만지는 주체 — 전표의 "보유자"·"admin" 판정에 필요한 것 전부다 */
/** 하트비트가 받는 대기 표시 — 모양은 `ClaimAwaitingInput`(zod)이고 어휘 · 시각은 `writeAwaiting` 이 본다 */
export interface ClaimAwaitingInput {
  kind: string;
  refs?: string[] | null | undefined;
  until?: string | null | undefined;
}

/** 기록된 대기 표시(REQ-API-275) */
export interface ClaimAwaiting {
  kind: string;
  refs: string[];
  until: Date;
}

export interface ClaimActor {
  projectId: string;
  userId: string;
  /** 에이전트 세션. 사람의 REST 호출에는 없다 */
  sessionId: string | null;
  isAdmin: boolean;
}

export interface ClaimInput {
  projectId: string;
  taskId: string;
  /** 사람이 직접 잡으면 null */
  sessionId: string | null;
  userId: string;
  scope: ClaimScope;
  leaseSeconds?: number;
}

export interface ClaimResult {
  claimId: string;
  leaseExpiresAt: Date;
  /** warn·info 겹침 — 통과시키되 양쪽에 알린다(spec-workflow §4.4 단계 3) */
  warnings: Overlap[];
  /** 같은 세션의 재호출이면 기존 클레임을 그대로 돌려준다(멱등, 리스 연장 없음) */
  replayed: boolean;
  /**
   * **되찾았는가**(2026-09-28 · REQ-API-228) — 클레임을 잃은 `claimed`·`in_progress`·`in_review` 를 상태 그대로
   * 다시 잡았으면 참이다. 그때 `status` 가 이어 갈 자리다(`in_review` 면 곧바로 `done` 으로 갈 수 있다).
   */
  reclaimed: boolean;
  /** 클레임 뒤 Task 의 상태 — 새로 잡으면 `claimed`, 되찾으면 원래 상태 */
  status: string;
}

/** 전이 판정이 읽는 활성 클레임 한 행 — 보유자·세션·리스 만료 여부만 본다. */
interface ActiveClaimGuard extends Record<string, unknown> {
  id: string;
  agent_session_id: string | null;
  user_id: string;
  expired: boolean;
}

export interface ReadyCandidate extends Record<string, unknown> {
  id: string;
  key: string;
  title: string;
  priority: string;
  goal_md: string;
  output_format_md: string;
  tools_sources_md: string;
  boundaries_md: string;
  source_spec_version_id: string | null;
  baseline_id: string | null;
  baseline: string | null;
  /** 기준 문서를 여는 데 필요한 것 — `nerv_spec_get(spec_key, version_no)` 가 그대로 받는다 */
  spec_key: string | null;
  version_no: number | null;
  /** 앞 사람이 `nerv_task_release(state_note)` 로 남긴 인수인계 노트 */
  handoff_note: string | null;
}

/**
 * Task 한 건을 가리키는 조건 — **키와 UUID 를 둘 다 받는다**(§1.4b).
 * 아무 문자열이나 `::uuid` 로 캐스팅하면 22P02 가 나고, 그건 "못 찾았다"가 아니라 500 이다.
 */
/**
 * 에이전트가 할 수 없는 보관 — 무엇 때문인지(`why`)와 대신 할 일을 함께 준다. `reason` 은 대신할 작업이 없는 사유,
 * `started` 는 클레임이나 증적이 있는 작업, `restore` 는 복원이다(REQ-API-284 · 285)
 */
function humanOnlyArchive(why: 'reason' | 'started' | 'restore'): NervError {
  return new NervError(NERV_ERROR.HUMAN_ONLY, msg('error.human_only.task_archive'), {
    kind: 'human_only',
    action: 'task_archive',
    why,
    next_actions: ['nerv_question_create'],
  });
}

function taskMatch(ref: string): SQL {
  const parsed = entityRef(ref);
  return parsed.id === null ? sql`t.key = ${ref}` : sql`t.id = ${parsed.id}`;
}

/**
 * SQL 쪽 `isDelegationFilled` — NULL · 공백 · 임포트 자리표시자는 **빈 것**이다(REQ-API-175).
 * 판정이 코드(`isDelegationFilled`)와 SQL 두 자리에 있으므로 자리표시자 목록은 한 곳
 * (`DELEGATION_PLACEHOLDER_TEXTS`)에서 온다. 앞뒤 공백은 JS `trim()` 과 같게 공백·탭·줄바꿈을 걷는다.
 */
function filledSql(column: SQL): SQL {
  const trimmed = sql`btrim(${column}, chr(32) || chr(9) || chr(10) || chr(13))`;
  const placeholders = sql.join(
    DELEGATION_PLACEHOLDER_TEXTS.map((text) => sql`${text}`),
    sql`, `,
  );
  return sql`(coalesce(${trimmed}, '') <> '' AND ${trimmed} NOT IN (${placeholders}))`;
}

/**
 * 작업의 근거 문서 — 기준 버전으로 이어지든 요구사항으로 이어지든 같은 문서다. 임포트 레거시는
 * 기준 버전 없이 요구사항만 가리키므로 두 길을 다 본다. `t` 는 task 별칭이다.
 */
function basisSpecIdsSql(): SQL {
  return sql`(SELECT sv_b.spec_id FROM spec_version sv_b WHERE sv_b.id = t.source_spec_version_id
              UNION ALL
              SELECT r_b.spec_id FROM requirement r_b WHERE r_b.id = t.source_requirement_id)`;
}

@Injectable()
export class TaskService {
  private readonly logger = new Logger(TaskService.name);

  constructor(
    private readonly claims: ClaimService,
    private readonly events: EventService,
    private readonly questions: QuestionService,
    // 지시 역채널 — 세션이 그것을 들고 있다(SessionModule → TaskModule 방향은 없어 순환이 아니다)
    private readonly sessions: SessionService,
    // 플랜 승인 카드를 만드는 자리 — 결재를 만드는 규칙은 저 서비스 한 곳이다(D-05)
    private readonly approvals: ApprovalService,
    @InjectDb() private readonly db: NervDb,
    // fail-open 을 남긴 직후 격상을 본다(2026-10-15 · REQ-API-319) — 판정은 저 서비스 한 곳이다
    private readonly failopen: FailopenService,
  ) {}

  /**
   * ready 큐 — **질의 결과이지 문서가 아니다**(spec-workflow §4.2).
   * clemvion 에서 백로그 조망을 담당하던 인덱스 문서가 부패해 삭제된 것이 이 설계의 근거다.
   *
   * ready(task) ⟺ 승인된 기준 버전 + 위임 명세 4요소 + 선행 의존 전부 done + blocked_reason 없음
   */
  async next(input: { projectId: string; limit?: number }): Promise<ReadyCandidate[]> {
    const limit = Math.min(input.limit ?? 10, 50);
    const { rows } = await this.db.execute<ReadyCandidate>(sql`
      SELECT t.id, t.key, t.title, t.priority::text AS priority,
             t.goal_md, t.output_format_md, t.tools_sources_md, t.boundaries_md,
             t.source_spec_version_id, t.baseline_id, bl.name AS baseline,
             -- **기준 문서를 열 수 있게 한다**(REQ-API-081). 조인은 처음부터 있었는데 sv 에서
             -- 아무것도 고르지 않아, 스킬 6단계("기준 버전으로 nerv_spec_get")를 응답만으로는
             -- 수행할 수 없었다 — id 는 있는데 키와 버전 번호가 없었다.
             s.key AS spec_key, sv.version_no,
             -- 앞 사람이 남긴 인수인계 노트 — "왜 내려놨나" 가 후보 목록에서 보여야 한다
             (SELECT c.release_note FROM claim c
               WHERE c.task_id = t.id AND c.release_note IS NOT NULL
               ORDER BY c.released_at DESC NULLS LAST LIMIT 1) AS handoff_note
        FROM task t
        LEFT JOIN spec_version sv ON sv.id = t.source_spec_version_id
        LEFT JOIN spec s ON s.id = sv.spec_id
        LEFT JOIN spec_baseline bl ON bl.id = t.baseline_id
       WHERE t.project_id = ${input.projectId}
         AND t.status = 'ready'
         -- **보관한 작업은 후보가 아니다**(2026-10-10 · REQ-API-286)
         AND t.archived_at IS NULL
         AND t.blocked_reason IS NULL
         -- 위임 명세 4요소 — CHECK 가 이미 막지만 질의에서도 확인한다(방어적)
         AND t.goal_md IS NOT NULL AND t.output_format_md IS NOT NULL
         AND t.tools_sources_md IS NOT NULL AND t.boundaries_md IS NOT NULL
         -- 기준 버전이 있으면 승인된 것이어야 한다. **기준선으로 개발하는 작업은 남긴다**
         -- (2026-09-27 사람 결정 M9 · REQ-API-210) — 세트가 약속이라, 핀 문서에 새 승인본이 나와도
         -- "그 세트로 개발한다" 는 그대로다. 예전에는 큐에서 조용히 빠져 찾을 길이 없었다
         AND (t.source_spec_version_id IS NULL OR sv.status = 'approved' OR t.baseline_id IS NOT NULL)
         -- **보관한 문서를 근거로 한 작업은 후보가 아니다**(2026-10-04 · REQ-API-255). 보관은 활성
         -- 클레임만 막으므로, 이 줄이 없던 동안 폐기한 문서의 ready 작업을 에이전트가 새로 집어 갔다
         AND NOT EXISTS (
           SELECT 1 FROM spec xs WHERE xs.archived_at IS NOT NULL AND xs.id IN ${basisSpecIdsSql()}
         )
         -- 선행 의존(blocks)이 전부 done
         AND NOT EXISTS (
           SELECT 1 FROM task_dependency d
             JOIN task dep ON dep.id = d.depends_on_task_id
            WHERE d.task_id = t.id AND d.kind = 'blocks' AND dep.status <> 'done'
              -- 보관한 작업은 아무도 기다리지 않는다(보관할 때 의존을 옮기거나 풀지만 방어로도 본다)
              AND dep.archived_at IS NULL
         )
         -- 이미 활성 클레임이 있으면 후보가 아니다
         AND NOT EXISTS (
           SELECT 1 FROM claim c WHERE c.task_id = t.id AND c.status = 'active'
         )
       -- 미표기(NULL)는 맨 뒤다 — PG 의 ASC 기본이 NULLS LAST 이고 그것이 우리가 원하는 것이다
       ORDER BY t.priority ASC, t.created_at ASC
       LIMIT ${limit}
    `);
    return rows;
  }

  /**
   * EP-TASK-01 — S4 보드 레인용. **커서 페이지네이션이다**(§1.6).
   *
   * 전량을 주던 때가 있었다: clemvion 실측 487건 · 229 KB 였고, 그 중 done 이 419건
   * (86%)이었다(2026-08-23). 보드는 레인마다 이 목록을 부르므로 한 레인이 커져도
   * 나머지가 함께 무거워지지 않는다.
   *
   * `includeArchived` 는 **done 레인의 창**을 연다(screens.md §2.5 `done(7d)`).
   * 아카이브를 상태값으로 두지 않은 이유는 상수 `TASK_DONE_WINDOW_DAYS` 에 적어 두었다.
   */
  async list(input: {
    projectId: string;
    statuses?: string[] | null;
    assigneeUserId?: string | null;
    /** `?ai=1` — 에이전트 세션이 쥔 것만(`delegate_session_id`) */
    agentOnly?: boolean;
    specId?: string | null;
    /** **지난 완료**(done 창 밖)도 포함 — 이름이 오래돼 `archived` 지만 보관과는 다르다(REQ-API-286) */
    includeArchived?: boolean;
    /** **보관한 작업**(2026-10-10 · REQ-API-286) — 없으면 빼고, `include` 면 함께, `only` 면 그것만 */
    archived?: 'include' | 'only' | null;
    /** **제목 · 작업 키 부분 일치**(2026-10-11 · REQ-API-295) — 대소문자를 가리지 않는다. 앞뒤 공백만 있으면 거르지 않는다 */
    q?: string | null;
    limit?: number;
    cursor?: string | undefined;
    /**
     * 첫 쪽에 **총수**(`total`)를 함께 준다(REQ-API-365) — 보드의 레인 건수다. REST 목록만 켠다:
     * `nerv_task_list` 의 응답은 그대로다.
     */
    withTotal?: boolean;
  }): Promise<{ items: Record<string, unknown>[]; next_cursor: string | null; total?: number }> {
    // 모르는 상태는 거절이지 무시가 아니다(§1.4j) — 예전에는 그대로 `::task_status` 로
    // 캐스팅해 **사용자의 오타가 500** 이 됐다(라이브 실측 2026-09-03: `?status=doing`).
    const statuses =
      input.statuses == null ? null : assertVocab(input.statuses, taskStatus.enumValues, 'status');
    const statusFilter =
      statuses === null || statuses.length === 0
        ? sql``
        : sql` AND t.status IN (${sql.join(
            statuses.map((st) => sql`${st}::task_status`),
            sql`, `,
          )})`;
    const assignee =
      input.assigneeUserId == null ? sql`` : sql` AND t.assignee_user_id = ${input.assigneeUserId}`;
    /**
     * `?ai=1` — **에이전트 세션이 쥐고 있는 작업**(2026-09-06 · REQ-API-122).
     *
     * 뜻을 못 박는다: `delegate_session_id` 가 있는 것이지 `assignee_user_id` 로 사람이
     * 지정된 것이 아니다. 보드가 답하는 물음이 **"지금 무엇이 도는가"** 이기 때문이고,
     * 정의를 적어 두지 않으면 같은 이름이 두 뜻을 갖게 된다 — 이 저장소가 "스코프" 에서
     * 한 이름이 세 가지를 가리키는 것을 이미 겪었다.
     */
    const agent = input.agentOnly !== true ? sql`` : sql` AND t.delegate_session_id IS NOT NULL`;
    // **키든 UUID 든 받는다**(§1.4b). 예전에는 UUID 만 받았는데, 사람과 화면과 도구가
    // 쓰는 것은 고정 ID다 — 키를 넣으면 조용히 0건이 되어 "그 스펙에 Task 가 없다" 로 읽혔다.
    const specRef = entityRef(input.specId ?? null);
    const spec =
      specRef.id === null && specRef.key === null
        ? sql``
        : specRef.id !== null
          ? sql` AND sv.spec_id = ${specRef.id}`
          : sql` AND sv.spec_id = (SELECT id FROM spec
                                    WHERE project_id = ${input.projectId} AND key = ${specRef.key})`;

    // done 은 시간이 지나면 배경이 된다 — 창 밖의 것은 기본 결과에서 빠진다.
    //
    // `done_at IS NOT NULL` 은 **중복 방어**다: `task_done_at_ck` 가 done → done_at 을
    // 이미 보장하므로 지금은 항상 참이다. 그래도 두는 이유는 NULL 의 성질이다 — 이 절이
    // 없으면 done_at 이 NULL 인 순간 비교가 NULL 이 되고 `NOT (true AND NULL)` 도 NULL 이라
    // **행이 조용히 사라진다**. 제약이 바뀌는 날 감춰지는 쪽으로 틀어지지 않게 한다.
    const doneWindow =
      input.includeArchived === true
        ? sql``
        : sql` AND NOT (t.status = 'done' AND t.done_at IS NOT NULL
                        AND t.done_at < now() - ${`${TASK_DONE_WINDOW_DAYS} days`}::interval)`;
    // **보관한 작업은 기본에서 빠진다**(2026-10-10 · REQ-API-286) — 진행하지 않기로 한 작업이 레인에 남으면 아무도
    // 지우지 못하는 줄이 된다. 보관 보기는 그것만 본다
    const archivedFilter =
      input.archived === 'include'
        ? sql``
        : input.archived === 'only'
          ? sql` AND t.archived_at IS NOT NULL`
          : sql` AND t.archived_at IS NULL`;

    // **제목 · 작업 키 부분 일치**(2026-10-11 · REQ-API-295). `LIKE` 가 아니라 `strpos` 다 — 사람이 친 `%` · `_` 가
    // 와일드카드가 되지 않는다(키 검색 search.service.ts 와 같은 방식). 길이는 자른다: 제목보다 긴 검색어는 맞을 수 없다
    const q = (input.q ?? '').trim().slice(0, TASK_QUERY_MAX);
    const titleFilter =
      q === ''
        ? sql``
        : sql` AND (strpos(lower(t.title), lower(${q})) > 0 OR strpos(lower(t.key), lower(${q})) > 0)`;

    // 커서는 정렬 키와 **같은 순서**를 따라야 한다 — (priority ASC, updated_at DESC, id ASC).
    // id 를 마지막에 두는 이유는 동률 때문이다: priority·updated_at 이 같은 두 행이 있으면
    // 커서가 어느 쪽을 가리키는지 정해지지 않아 한 건이 영영 안 나오거나 두 번 나온다.
    // priority 는 **enum 으로 견준다** — `ORDER BY` 가 보는 것이 열거 순서이므로,
    // 텍스트로 견주면 값 이름이 바뀌는 날 정렬과 커서가 조용히 갈라진다.
    //
    // **우선순위는 NULL 일 수 있다**(2026-09-07 · 0024). 미표기는 `P2` 의 축약이 아니라
    // 표기가 없었다는 사실이고, `ORDER BY t.priority` 는 그것을 맨 뒤로 보낸다(PG 의 ASC
    // 기본이 NULLS LAST 다). 커서도 **그 정렬을 술어로 그대로** 써야 한다 — 행 비교
    // (`>`)는 NULL 앞에서 UNKNOWN 이 되어 남은 쪽을 통째로 잃는다.
    //
    // **세 자리를 캐스팅 전에 거른다**(2026-09-10 · `common/cursor.ts` 가 이미 그러라고
    // 적어 둔 규칙인데 이 목록만 따르지 않았다). 낡거나 망가진 커서가 그대로 `::timestamptz`·
    // `::uuid`·`::task_priority` 로 들어가면 22007·22P02 가 되고, 커서 하나가 화면을 통째로
    // 깨뜨린다. 한 자리라도 어긋나면 **처음부터** 보여 준다 — 이벤트·알림·세션과 같은 태도다.
    const after = decodeCursor(input.cursor);
    const afterAt = cursorTimestamp(after?.[1]);
    const afterRowId = cursorId(after?.[2]);
    // `null` 은 미표기 무리(정당한 값)이고 `undefined` 는 어휘 밖(커서가 망가졌다)이다 — 둘은 다르다
    const afterPriority =
      after === null || after[0] === null
        ? null
        : (taskPriority.enumValues as readonly string[]).includes(String(after[0]))
          ? String(after[0])
          : undefined;
    const usable = after !== null && afterAt !== null && afterRowId !== null;
    const tail = sql`(t.updated_at < ${afterAt}::timestamptz
            OR (t.updated_at = ${afterAt}::timestamptz
                AND t.id > ${afterRowId}::uuid))`;
    const seek =
      !usable || afterPriority === undefined
        ? sql``
        : afterPriority === null
          ? // 이미 NULL 무리 안이다 — 그 뒤는 같은 무리의 나머지뿐이다
            sql` AND t.priority IS NULL AND ${tail}`
          : // NULL 은 모든 값보다 뒤이므로 **무조건** 다음 쪽에 든다
            sql` AND (t.priority IS NULL
                  OR t.priority > ${afterPriority}::task_priority
                  OR (t.priority = ${afterPriority}::task_priority AND ${tail}))`;
    const limit = pageLimit(input.limit);
    // 목록과 총수가 **같은 조건**을 쓴다 — 커서(`seek`)만 목록의 것이다
    const where = sql`t.project_id = ${input.projectId}${statusFilter}${assignee}${agent}${spec}${doneWindow}${archivedFilter}${titleFilter}`;

    const { rows } = await this.db.execute<Record<string, unknown>>(sql`
      SELECT t.id, t.key, t.title, t.status::text AS status, t.priority::text AS priority,
             t.assignee_user_id, u.display_name AS assignee_name,
             t.rebrief_required_at, t.blocked_reason,
             -- 커서가 이 값을 그대로 싣는다 — **정밀도를 드라이버에 맡기지 않는다**(세션 보드와 같은 규칙).
             -- 지금 µs 가 오는 것은 drizzle 이 질의마다 timestamptz 파서를 항등으로 덮기 때문이고
             -- (common/database.module.ts), 그 덮개가 걷히는 날 µs 가 조용히 잘려 행을 건너뛴다.
             t.updated_at::text AS updated_at,
             s.key AS spec_key, s.id AS source_spec_id, sv.version_no AS basis_version_no,
             (sv.status = 'superseded') AS basis_superseded,
             c.id AS claim_id, c.agent_session_id AS claim_session_id, c.lease_expires_at,
             -- **누가 실행하는가**(2026-09-24 · REQ-API-180). 세션 id 만 주면 보드가 "에이전트가 쥐었다"
             -- 는 말도, 그 세션으로 가는 길도 만들 수 없었다(D-08 담당·실행 분리)
             cs.hostname AS claim_hostname, cs.agent_type::text AS claim_agent_type,
             cs.state::text AS claim_session_state,
             -- **승격·전이와 같은 판정이다**(REQ-API-175). "NULL 이 아닌가" 만 보던 동안 임포트
             -- 자리표시자를 찬 것으로 셌고, 되돌린 임포트 작업이 [채우기] 없이 backlog 에 갇혔다
             (${filledSql(sql`t.goal_md`)} AND ${filledSql(sql`t.output_format_md`)}
              AND ${filledSql(sql`t.tools_sources_md`)} AND ${filledSql(sql`t.boundaries_md`)})
               AS delegation_complete,
             -- 보관 표시(REQ-API-286) — 보관 보기에서 사유와 대신할 작업을 보인다
             t.archived_at::text AS archived_at, t.archive_reason::text AS archive_reason,
             (SELECT sup.key FROM task sup WHERE sup.id = t.superseded_by_task_id) AS superseded_by
        FROM task t
   -- 담당자는 **이름으로** 준다. id 만 주면 화면이 아무것도 못 그리고, 목록마다
   -- 사용자를 다시 조회하면 N+1 이다(2026-08-23 — 보드 아바타).
   LEFT JOIN "user" u ON u.id = t.assignee_user_id
   LEFT JOIN spec_version sv ON sv.id = t.source_spec_version_id
   LEFT JOIN spec s ON s.id = sv.spec_id
   LEFT JOIN claim c ON c.task_id = t.id AND c.status = 'active'
   LEFT JOIN agent_session cs ON cs.id = c.agent_session_id
       WHERE ${where}${seek}
       ORDER BY t.priority, t.updated_at DESC, t.id
       LIMIT ${limit + 1}
    `);
    // 한 건 더 받아 "다음이 있나"를 판정한다 — 총수는 아래에서 필요할 때만 센다.
    const items = rows.slice(0, limit);
    const last = items[items.length - 1];
    const next =
      rows.length > limit && last !== undefined
        ? encodeCursor([
            // 미표기는 커서에서도 NULL 이다 — 문자열 'null' 로 접으면 다음 쪽이 어긋난다
            last['priority'] == null ? null : String(last['priority']),
            // **드라이버가 준 텍스트 그대로**(2026-09-10 · `common/cursor.ts` 가 적어 둔 규칙).
            // `new Date(...).toISOString()` 왕복은 µs 를 ms 로 잘라 `=` 동률 판정을 깨뜨린다:
            // 경계 행이 `.41567` 인데 커서에 `.415` 가 실리면, 같은 ms 안의 `.41523` 은
            // `< .415` 도 `= .415` 도 아니어서 **영영 나오지 않는다.** `updated_at` 기본값이
            // `now()`(트랜잭션 시각)라 한 트랜잭션 안은 값이 정확히 같아 `id` 타이브레이크가
            // 먹지만, 임포터처럼 **트랜잭션을 빠르게 이어 만든 행들**이 그 창에 빠졌다
            // (실측: L2 전체 7회 중 1회 — `정렬 미표기1` 한 건이 사라졌다).
            String(last['updated_at']),
            String(last['id']),
          ])
        : null;
    // 총수는 **첫 쪽에만** 준다 — 다음 쪽마다 다시 세면 [더 보기]가 같은 값을 되풀이해 센다. 망가진 커서는
    // 처음부터 보여 주므로 첫 쪽이다. 한 쪽에 다 담겼으면 받은 수가 곧 총수라 세지 않는다(대부분의 레인이 그렇다)
    const firstPage = !usable || afterPriority === undefined;
    if (input.withTotal !== true || !firstPage) return { items, next_cursor: next };
    if (next === null) return { items, next_cursor: next, total: items.length };
    const { rows: counted } = await this.db.execute<{ total: number }>(sql`
      SELECT count(*)::int AS total
        FROM task t
   LEFT JOIN spec_version sv ON sv.id = t.source_spec_version_id
       WHERE ${where}
    `);
    return { items, next_cursor: next, total: counted[0]?.total ?? items.length };
  }

  /** EP-TASK-04 — 위임 명세·활성 클레임·의존·Evidence 전량. */
  /**
   * EP-TASK-02 — Task 한 건. **키든 UUID 든 받는다**(§1.4b).
   *
   * 예전에는 키만 받았다 — 그런데 옆의 `nerv_task_claim`·`nerv_task_update` 는 둘 다
   * 받으므로, 같은 이름의 인자가 도구마다 다른 것을 뜻하는 상태였다(스펙 축에서 이미
   * 한 번 고친 종류다).
   */
  async get(input: { projectId: string; taskKey: string }): Promise<Record<string, unknown>> {
    const { rows } = await this.db.execute<Record<string, unknown>>(sql`
      SELECT t.*, t.status::text AS status, t.priority::text AS priority,
             s.key AS spec_key, sv.version_no AS basis_version_no,
             (sv.status = 'superseded') AS basis_superseded,
             -- **근거는 사람 말로 보여야 한다**(2026-09-07 · REQ-API-142). 화면이 UUID 원문을
             -- 그리던 자리다 — 요구사항의 고정 ID(REQ-…)가 사람이 아는 이름이다.
             r.ref AS source_requirement_ref, r.statement_md AS source_requirement_statement,
             -- 상세 머리가 **담당**을 이름으로 말한다(REQ-API-180) — 목록은 싣는데 상세는 id 뿐이었다
             au.display_name AS assignee_name,
             -- **기준선 이름**(M8 · REQ-API-204) — id 만 주던 동안 nerv_spec_get(baseline)으로
             -- 옮길 값이 없었다(그 인자는 이름을 받는다)
             bl.name AS baseline,
             -- **보관**(REQ-API-284) — 대신할 작업은 키로, 보관한 사람은 이름으로 준다. 상태와 따로 읽는다
             t.archive_reason::text AS archive_reason, sup.key AS superseded_by,
             arc.display_name AS archived_by_name,
             -- **재검증 작업이 다시 보는 완료 작업**(2026-10-16 · 사람 결정 · REQ-DB-053) — 키로 준다. 재검증 작업이 아니면 null
             rv.key AS reverifies_task_key
        FROM task t
   LEFT JOIN "user" au ON au.id = t.assignee_user_id
   LEFT JOIN task sup ON sup.id = t.superseded_by_task_id
   LEFT JOIN task rv ON rv.id = t.reverifies_task_id
   LEFT JOIN "user" arc ON arc.id = t.archived_by_user_id
   LEFT JOIN spec_baseline bl ON bl.id = t.baseline_id
   LEFT JOIN spec_version sv ON sv.id = t.source_spec_version_id
   LEFT JOIN spec s ON s.id = sv.spec_id
   LEFT JOIN requirement r ON r.id = t.source_requirement_id
       WHERE t.project_id = ${input.projectId} AND ${taskMatch(input.taskKey)}
    `);
    const task = rows[0];
    if (task === undefined) {
      throw new NervError(NERV_ERROR.PRECONDITION, msg('error.task.not_found'), {
        kind: 'not_found',
        task: input.taskKey,
      });
    }

    const taskId = task['id'] as string;
    const { rows: claims } = await this.db.execute<Record<string, unknown>>(sql`
      SELECT c.id, c.agent_session_id, c.status::text AS status, c.lease_expires_at, c.acquired_at,
             se.external_session_id, se.hostname, se.agent_type::text AS agent_type, c.user_id,
             -- 세션이 일한 브랜치 — 리뷰가 없는 브랜치의 면제를 고를 때 후보가 된다(2026-10-16 · REQ-WEB-327)
             se.branch,
             -- 선언한 범위 — 겹침 판정이 보는 것이 무엇인지 사람도 봐야 한다(SCR-07)
             c.scope_spec_ids, c.scope_file_globs
        FROM claim c LEFT JOIN agent_session se ON se.id = c.agent_session_id
       WHERE c.task_id = ${taskId} ORDER BY c.acquired_at DESC LIMIT 10
    `);
    // **리뷰는 Task 에서 보인다**(2026-09-07 · REQ-API-142 · FR-13 양방향 드릴다운).
    // 리뷰 → Task 방향은 있었는데 그 반대가 응답에 없어, 작업 상세에서 "이 작업이 리뷰를
    // 지났는가" 를 알 길이 없었다 — done 게이트가 그것을 조건으로 삼는데도 그랬다.
    const { rows: reviews } = await this.db.execute<Record<string, unknown>>(sql`
      SELECT rs.id, rs.kind::text AS kind, rs.branch, rs.head_sha, rs.round_no,
             rs.state::text AS state, rs.completed_at,
             (SELECT count(*)::int FROM finding f
               WHERE f.last_session_id = rs.id AND f.severity = 'critical' AND f.status = 'open'
             ) AS open_critical
        FROM review_session rs
       WHERE rs.task_id = ${taskId}
       ORDER BY rs.round_no DESC LIMIT 10
    `);
    const { rows: deps } = await this.db.execute<Record<string, unknown>>(sql`
      SELECT d.depends_on_task_id, d.kind::text AS kind, dt.key, dt.title, dt.status::text AS status,
             dt.archived_at::text AS archived_at
        FROM task_dependency d JOIN task dt ON dt.id = d.depends_on_task_id
       WHERE d.task_id = ${taskId}
    `);
    // **`repo` 도 싣는다**(2026-09-10 · REQ-API-157). 열은 "멀티 저장소 대비" 로 처음부터
    // 있었고 GitHub 웹훅이 `repository.full_name` 을 채우는데(`webhook.service.ts`),
    // 상세가 그것을 고르지 않아 화면은 증적 전부를 **프로젝트의 저장소 하나**로 읽었다 —
    // 저장소가 둘 이상인 프로젝트에서 커밋 링크가 조용히 남의 저장소를 가리킨다.
    const { rows: evidence } = await this.db.execute<Record<string, unknown>>(sql`
      SELECT id, kind::text AS kind, locator, note, repo, source::text AS source, created_at
        FROM evidence WHERE task_id = ${taskId} ORDER BY created_at
    `);

    // **리뷰 면제의 기록**(2026-10-09 · REQ-API-274 · REQ-WEB-299) — 누가 · 언제 · 왜 · 어느 종류를. 면제는 결재 레코드라
    // 지워지지 않는다. 코드 계열 면제는 코드 증적이 붙은 작업에서 done 게이트가 세지 않으므로 그 사실도 함께 준다.
    // 끝낸 면제(2026-10-17 · REQ-API-357)도 그대로 보이고 끝낸 사람 · 시각 · 사유를 함께 준다 — done 게이트는 세지 않는다.
    // 낸 사람(`by_user_id`)은 화면이 [면제 끝내기]를 그릴지 정하는 재료다(`canRevokeWaiver`)
    const { rows: waiverRows } = await this.db.execute<{
      id: string;
      kinds: string[] | null;
      reason: string;
      at: unknown;
      by_name: string | null;
      by_user_id: string | null;
      revoked_at: unknown;
      revoked_by_name: string | null;
      revoke_reason: string | null;
    }>(sql`
      SELECT a.id, a.bypass_kinds::text[] AS kinds, a.bypass_reason AS reason, a.decided_at AS at,
             u.display_name AS by_name, a.decided_by_user_id AS by_user_id,
             a.revoked_at, ru.display_name AS revoked_by_name, a.revoke_reason
        FROM approval a LEFT JOIN "user" u ON u.id = a.decided_by_user_id
   LEFT JOIN "user" ru ON ru.id = a.revoked_by_user_id
       WHERE a.is_bypass AND a.subject_type = 'gate_bypass' AND a.subject_id = ${taskId}
       ORDER BY a.decided_at
    `);
    const hasCodeEvidence = evidence.some((e) =>
      (CODE_EVIDENCE_KINDS as readonly string[]).includes(String(e['kind'])),
    );
    const reviewWaivers = waiverRows.map((w) => ({
      ...w,
      // 코드 증적이 있어 done 게이트가 세지 않는 종류 — 범위 없는 면제는 예전 그대로 전부 적용된다
      void_kinds:
        w.kinds === null || !hasCodeEvidence
          ? []
          : w.kinds.filter((k) => (CODE_REVIEW_KINDS as readonly string[]).includes(k)),
    }));

    return {
      ...task,
      // **본문의 지문**(REQ-API-254) — 본문을 고칠 때 `base_hash` 로 되돌려 주면 그 사이 누가 고쳤는지 서버가 안다
      body_hash: bodyHash(task['body_md'] as string | null),
      // **위임 명세의 지문**(REQ-API-282) — 네 칸을 고칠 때 `base_brief_hash` 로 되돌려 준다
      brief_hash: briefHash({
        goal_md: (task['goal_md'] as string | null) ?? null,
        output_format_md: (task['output_format_md'] as string | null) ?? null,
        tools_sources_md: (task['tools_sources_md'] as string | null) ?? null,
        boundaries_md: (task['boundaries_md'] as string | null) ?? null,
      }),
      claims,
      reviews,
      review_waivers: reviewWaivers,
      dependencies: deps,
      evidence,
      blocked_resolution: await this.blockedResolution(taskId, task, deps),
    };
  }

  /**
   * 무엇이 되면 이 작업이 풀리는가 — **파생이다. 저장하는 열이 아니다**
   * (2026-09-06 사람 결정 · REQ-API-118).
   *
   * 정본([3.5 스펙 워크플로우](spec-workflow.md) §2)은 `blocked` 진입에 "사유 코드와
   * **해소 조건**을 필수로 받는다" 고 적는다. 사유 코드는 어휘 4종으로 닫혔는데
   * (REQ-API-117), 해소 조건은 받을 열이 없었다.
   *
   * **열을 만들지 않은 이유.** 사유마다 해소 원천이 **이미 저장에 있다** — 질문은
   * `question.task_id`, 의존은 `task_dependency`, 기준 버전은 `rebrief_required_at`.
   * 여기에 `blocked_resolution_task_id` 같은 열을 하나 더 두면 **같은 사실에 포인터가
   * 둘**이 되고 둘은 언젠가 갈라진다(기준선/베이스라인 165곳 · 스코프 한 이름 세 뜻이
   * 그 자국이다). 게다가 그 열은 넷 중 하나에만 맞고 나머지 셋에는 NULL 이 들어간다 —
   * **넷 중 셋이 비는 열은 계약이 아니라 흔적**이다.
   *
   * 파생이라 얻는 것이 하나 더 있다: 서버가 **"이제 풀 수 있다" 를 판정할 수 있다.**
   * 지금은 `blocked_reason` 을 아무도 자동으로 지우지 않아, 선행 의존이 `done` 이 되어도
   * 사람이 손으로 전이를 다시 눌러야 풀린다 — 화면이 그것을 말해 줄 수 있게 된다.
   *
   * **`satisfied: null` 은 "아니다" 가 아니라 "서버가 판정할 수 없다" 다.** `external`
   * 은 저장소 밖의 사정이라 파생할 원천이 없고, `spec_conflict` 는 기준 버전이 밀려나
   * 있지 **않으면** 서버가 아는 신호가 없다(스펙이 틀렸다는 판단은 사람의 것이다).
   * 모르는 것을 `false` 로 적으면 화면은 그것을 "아직 막혀 있다" 로 읽는다.
   */
  private async blockedResolution(
    taskId: string,
    task: Record<string, unknown>,
    deps: Record<string, unknown>[],
  ): Promise<Record<string, unknown> | null> {
    const reason = task['blocked_reason'];
    if (typeof reason !== 'string' || reason === '') return null;

    if (reason === 'awaiting_answer') {
      const { rows } = await this.db.execute<Record<string, unknown>>(sql`
        SELECT id, title, status::text AS status, urgency::text AS urgency
          FROM question WHERE task_id = ${taskId} AND status = 'open'
         ORDER BY created_at
      `);
      return {
        reason,
        source: 'question',
        satisfied: rows.length === 0,
        pending: rows.map((q) => ({ kind: 'question', ...q })),
      };
    }

    if (reason === 'dependency_broken') {
      // **`blocks` 만 센다** — ready 판정이 보는 것과 같은 조건이다(`next()`).
      // 두 자리가 다른 조건을 쓰면 화면이 "풀 수 있다" 는데 큐는 안 올려 준다.
      // 보관한 작업은 아무도 기다리지 않는다(REQ-API-286 · `pendingDependencies` 와 같은 조건)
      const pending = deps.filter(
        (d) => d['kind'] === 'blocks' && d['status'] !== 'done' && d['archived_at'] == null,
      );
      return {
        reason,
        source: 'task_dependency',
        satisfied: pending.length === 0,
        pending: pending.map((d) => ({
          kind: 'task',
          id: d['depends_on_task_id'],
          key: d['key'],
          title: d['title'],
          status: d['status'],
        })),
      };
    }

    if (reason === 'spec_conflict') {
      const superseded = task['basis_superseded'] === true;
      const rebrief = task['rebrief_required_at'] != null;
      if (!superseded && !rebrief) {
        // 기준 버전이 멀쩡한데 스펙과 어긋난다는 것은 **사람의 판단**이다 — 서버는 모른다
        return { reason, source: null, satisfied: null, pending: [] };
      }
      return {
        reason,
        source: 'spec_version',
        satisfied: false,
        pending: [
          {
            kind: 'spec_version',
            id: task['source_spec_version_id'],
            key: task['spec_key'],
            version_no: task['basis_version_no'],
            superseded,
            rebrief_required: rebrief,
          },
        ],
      };
    }

    // external — 저장소 밖의 사정이라 가리킬 것이 없다. 자유 텍스트가 정직한 유일한 자리다
    return { reason, source: null, satisfied: null, pending: [] };
  }

  /**
   * EP-TASK-03 — 생성은 언제나 `backlog` 다.
   *
   * `ready` 로 직접 만들 수 없다는 것이 FR-05 의 핵심이다: 위임 명세 4요소가 채워졌는지
   * 서버가 확인한 뒤에만 승격한다. 클레임 가능한 작업 = 지시가 완결된 작업이라는 등식이
   * 깨지면 에이전트는 "무엇을 어디까지 하는지 모르는 채" 일을 시작하게 된다.
   */
  async create(input: {
    projectId: string;
    title: string;
    bodyMd?: string | null;
    sourceSpecVersionId?: string | null;
    /** 출처 요구사항 — 고정 ID(`REQ-…`)든 UUID 든 받는다(REQ-API-311 · `resolveRequirementRef()`) */
    sourceRequirementId?: string | null;
    /**
     * 기준 기준선 **이름**(REQ-API-087 · spec-workflow §4.1).
     *
     * 기준 버전이 "이 문서의 어느 버전" 이라면 기준선은 "**주변 문서까지 포함한 어느
     * 세트**" 다. 문서 하나의 핀만으로는 그것이 참조하는 문서들의 기준이 흔들린다.
     */
    baseline?: string | null;
    priority?: string | null;
    goalMd?: string | null;
    outputFormatMd?: string | null;
    toolsSourcesMd?: string | null;
    boundariesMd?: string | null;
    userId: string;
  }): Promise<Record<string, unknown>> {
    // 어휘의 정본은 `@nerv/schema` 다 — 모르는 값은 거절이지 500 이 아니다(REQ-API-112)
    const priority = assertVocab([input.priority ?? 'P2'], taskPriority.enumValues, 'priority')[0];
    // 이름을 id 로 바꾼다 — 없는 이름은 여기서 걸린다(조용히 NULL 로 만들지 않는다).
    const baselineId = await this.baselineIdOf(input.projectId, input.baseline ?? null);

    if (input.title.trim() === '') {
      throw new NervError(NERV_ERROR.PRECONDITION, msg('error.spec.title_required'), {
        kind: 'missing_title',
      });
    }
    // **기준 버전과 기준선이 같은 것을 가리키는가**(2026-09-27 사람 결정 M9 · REQ-API-210). 출처 문서가
    // 그 세트에 있는데 다른 버전을 기준으로 삼으면, 대상 문서와 주변 문서의 시점이 처음부터 섞인다
    if (baselineId !== null && input.sourceSpecVersionId != null) {
      await this.assertPinMatches(baselineId, input.baseline ?? '', input.sourceSpecVersionId);
    }
    // **출처 요구사항은 고정 ID 로도 온다**(2026-10-15 · 사람 결정 · REQ-API-311) — 에이전트가 읽는 요구사항은 고정 ID
    // 뿐인데 uuid 열에 그대로 넣어 22P02 였고 다른 프로젝트의 UUID 는 통과했다. 리뷰 발견과 같은 해소를 쓴다
    const sourceRequirementId = await resolveRequirementRef(
      this.db,
      input.projectId,
      input.sourceRequirementId,
      'source_requirement_id',
    );
    await this.assertBasisLive(this.db, {
      specVersionId: input.sourceSpecVersionId ?? null,
      requirementId: sourceRequirementId,
    });
    return this.events.transact(async (tx, emit) => {
      const taskId = newId();
      // 표시 키는 데이터 모델 §5.1 형식이다(`CLV-T-7QF3K2`). 이전 표기(`TSK-` + 16진 4자)는
      // 키 공간이 65,536뿐이라 프로젝트가 커지면 `task_key_uq` 에 걸려 원인 모를 오류가 났다.
      const key = displayKey(await this.projectKeyOf(tx, input.projectId), 'T', taskId);
      await tx.execute(sql`
        INSERT INTO task (id, project_id, key, title, body_md, status, priority,
                          source_spec_version_id, source_requirement_id, baseline_id,
                          goal_md, output_format_md, tools_sources_md, boundaries_md)
        VALUES (${taskId}, ${input.projectId}, ${key}, ${input.title}, ${input.bodyMd ?? null},
                'backlog', ${priority}::task_priority,
                ${input.sourceSpecVersionId ?? null}, ${sourceRequirementId},
                ${baselineId},
                ${input.goalMd ?? null}, ${input.outputFormatMd ?? null},
                ${input.toolsSourcesMd ?? null}, ${input.boundariesMd ?? null})
      `);
      await emit({
        type: NERV_EVENT.TASK_CREATED,
        projectId: input.projectId,
        subjectType: 'task',
        subjectId: taskId,
        // 화면의 쿼리 키 축은 고정 ID다(`CLV-T-…`) — UUID 만 실으면 단건 캐시가
        // 무효화되지 않아 작업 상세가 열린 채로 낡는다(screens.md §1.4)
        subjectKey: key,
        actorUserId: input.userId,
        isAgent: false,
        toState: 'backlog',
      });
      // **비운 칸을 바로 알린다**(2026-10-10 · REQ-API-283 · clemvion CLE-T-V54M21 · 2K6CDJ · CYS6YF). 칸을 비운 채 만든
      // 에이전트는 ready 로 올릴 수 없다는 것을 모르고 지나갔고, 나중에 알았을 때는 고칠 길이 없어 같은 작업을 다시
      // 만들었다. 지문도 함께 준다 — 다시 읽지 않고 `nerv_task_update` 로 채울 수 있다
      const brief: BriefFields = {
        goal_md: input.goalMd ?? null,
        output_format_md: input.outputFormatMd ?? null,
        tools_sources_md: input.toolsSourcesMd ?? null,
        boundaries_md: input.boundariesMd ?? null,
      };
      return {
        task_id: taskId,
        key,
        status: 'backlog',
        delegation_missing: briefMissing(brief),
        brief_hash: briefHash(brief),
      };
    });
  }

  /**
   * EP-TASK-05 — 위임 명세·우선순위·의존 수정. **4요소가 채워지고 의존이 해소되면 서버가
   * `ready` 로 승격한다** — 사람이 상태를 직접 올리는 경로를 두지 않는 것이 요점이다.
   */
  async update(input: {
    projectId: string;
    taskKey: string;
    title?: string | null;
    bodyMd?: string | null;
    priority?: string | null;
    goalMd?: string | null;
    outputFormatMd?: string | null;
    toolsSourcesMd?: string | null;
    boundariesMd?: string | null;
    assigneeUserId?: string | null;
    dependsOnKeys?: string[] | null;
    /** 기준 버전을 최신 승인본으로 옮기고 재브리핑 플래그를 지운다(REQ-API-121) */
    rebrief?: boolean | null;
    /** 새 기준선으로 옮긴다 · `null` 이면 푼다(M9 · REQ-API-210). 없으면 그대로다 */
    baseline?: string | null;
    /**
     * **읽은 본문의 지문**(`body_hash` — 2026-09-28 · clemvion 요청 N10 · 사람 결정 D12 · REQ-API-254). 주면 지금 본문의
     * 지문과 같을 때만 쓴다 — 그 사이 누가 고쳤으면 409 `stale_body` 다. 스펙 초안의 `base_hash` 와 같은 비교-교환이다
     */
    baseHash?: string | null;
    /**
     * **읽은 위임 명세의 지문**(`brief_hash` — 2026-10-10 · REQ-API-282). 주면 지금 네 칸의 지문과 같을 때만 쓴다 —
     * 그 사이 누가 고쳤으면 409 `stale_brief` 다. 에이전트가 MCP 로 명세를 고칠 때는 반드시 준다
     */
    baseBriefHash?: string | null;
    userId: string;
  }): Promise<Record<string, unknown>> {
    // 어휘의 정본은 `@nerv/schema` 다 — 모르는 값은 거절이지 500 이 아니다(REQ-API-112)
    const priorityValue =
      input.priority == null
        ? null
        : assertVocab([input.priority], taskPriority.enumValues, 'priority')[0];
    return this.events.transact(async (tx, emit) => {
      const { rows } = await tx.execute<{
        id: string;
        key: string;
        status: string;
        goal_md: string | null;
        output_format_md: string | null;
        tools_sources_md: string | null;
        boundaries_md: string | null;
        baseline_id: string | null;
        body_md: string | null;
      }>(sql`
        SELECT t.id, t.key, t.status::text AS status, t.goal_md, t.output_format_md,
               t.tools_sources_md, t.boundaries_md, t.baseline_id, t.body_md
          FROM task t
         -- **키와 UUID 를 둘 다 받는다**(2026-09-28 · REQ-API-239 · §1.4b). 키만 보고 있어서, UUID 로
         -- PATCH 하는 작업 상세의 [다시 브리핑] · [기준 옮기기] 가 언제나 not_found 였다
         WHERE t.project_id = ${input.projectId} AND ${taskMatch(input.taskKey)} FOR UPDATE
      `);
      const task = rows[0];
      if (task === undefined) {
        throw new NervError(NERV_ERROR.PRECONDITION, msg('error.task.not_found'), {
          kind: 'not_found',
          task: input.taskKey,
        });
      }
      // 보관한 작업은 고치지 않는다(REQ-API-286) — 고쳐도 아무도 그 작업을 하지 않는다
      await this.assertNotArchived(tx, task.id);

      // **읽은 뒤 누가 고쳤으면 쓰지 않는다**(REQ-API-254) — 행을 잠근 뒤에 비교해야 두 쓰기가 함께 통과하지 않는다
      if (input.baseHash != null && input.baseHash !== bodyHash(task.body_md)) {
        throw new NervError(NERV_ERROR.PRECONDITION, msg('error.task.stale_body'), {
          kind: 'stale_body',
          current_hash: bodyHash(task.body_md),
          hint: 'reread',
        });
      }
      // 위임 명세도 같다(REQ-API-282) — 비운 칸을 채우려던 에이전트가 사람이 방금 채운 칸을 덮지 않는다
      if (input.baseBriefHash != null && input.baseBriefHash !== briefHash(task)) {
        throw new NervError(NERV_ERROR.PRECONDITION, msg('error.task.stale_brief'), {
          kind: 'stale_brief',
          current_brief_hash: briefHash(task),
          hint: 'reread',
        });
      }

      // **기준선으로 개발하는 작업은 재브리핑하지 않는다**(2026-09-27 사람 결정 M9 · REQ-API-210).
      // 재브리핑은 기준 버전만 최신 승인본으로 옮기고 기준선은 그대로 둬서, 대상 문서는 지금 것이고
      // 주변 문서는 옛 세트가 됐다. 세트째 옮기는 것이 답이다 — 같은 요청에서 기준선을 풀면 받는다
      const staysOnBaseline =
        input.baseline === undefined
          ? task.baseline_id !== null
          : input.baseline !== null && input.baseline !== '';
      if (input.rebrief === true && staysOnBaseline) {
        throw new NervError(NERV_ERROR.PRECONDITION, msg('error.task.rebrief_baseline'), {
          kind: 'rebrief_baseline_task',
          field: 'rebrief',
          use: 'baseline',
        });
      }

      const merged = {
        goal_md: input.goalMd ?? task.goal_md,
        output_format_md: input.outputFormatMd ?? task.output_format_md,
        tools_sources_md: input.toolsSourcesMd ?? task.tools_sources_md,
        boundaries_md: input.boundariesMd ?? task.boundaries_md,
      };

      await tx.execute(sql`
        UPDATE task
           SET title = coalesce(${input.title ?? null}, title),
               body_md = coalesce(${input.bodyMd ?? null}, body_md),
               priority = coalesce(${priorityValue}::task_priority, priority),
               goal_md = ${merged.goal_md}, output_format_md = ${merged.output_format_md},
               tools_sources_md = ${merged.tools_sources_md}, boundaries_md = ${merged.boundaries_md},
               assignee_user_id = coalesce(${input.assigneeUserId ?? null}, assignee_user_id),
               updated_at = now()
         WHERE id = ${task.id}
      `);

      /**
       * **재브리핑 — 기준을 옮기고 플래그를 지운다**(REQ-API-121).
       *
       * 옮길 곳이 없으면(기준 버전이 없거나 이미 최신이면) 플래그만 지운다 — 그때는
       * "확인했다" 가 사실의 전부이기 때문이다. 옮길 곳이 있으면 **최신 승인본**으로 간다:
       * 재브리핑을 누른 사람은 그 버전을 읽고 누른 것이고, 중간 버전을 고를 이유가 없다.
       *
       * 위임 명세 4요소는 **건드리지 않는다.** 그것은 옛 버전 기준으로 쓰였을 수 있지만,
       * 서버가 다시 쓸 수는 없다 — 사람이 같은 화면에서 고치라고 폼이 열려 있다.
       */
      if (input.rebrief === true) {
        await tx.execute(sql`
          UPDATE task t
             SET source_spec_version_id = coalesce(
                   (SELECT v.id FROM spec_version v
                     WHERE v.spec_id = (SELECT sv.spec_id FROM spec_version sv
                                         WHERE sv.id = t.source_spec_version_id)
                       AND v.status = 'approved'
                     ORDER BY v.version_no DESC LIMIT 1),
                   t.source_spec_version_id),
                 rebrief_required_at = NULL,
                 updated_at = now()
           WHERE t.id = ${task.id}
        `);
      }

      /**
       * **기준선을 옮긴다**(M9 · REQ-API-210) — 세트와 기준 버전이 함께 간다. 출처 문서가 새 세트에
       * 있으면 그 핀이 기준 버전이 되고, 없으면 기준 버전은 그대로다. 옮기면 재브리핑 표시도 지운다:
       * 새 세트를 고른 사람은 그 세트를 읽고 고른 것이다. `null` 이면 기준선을 푼다.
       */
      if (input.baseline !== undefined) {
        const nextBaselineId =
          input.baseline === null || input.baseline === ''
            ? null
            : await this.baselineIdOf(input.projectId, input.baseline);
        await tx.execute(sql`
          UPDATE task t
             SET baseline_id = ${nextBaselineId},
                 source_spec_version_id = CASE
                   WHEN ${nextBaselineId}::uuid IS NULL THEN t.source_spec_version_id
                   ELSE coalesce(
                     (SELECT i.spec_version_id FROM spec_baseline_item i
                       WHERE i.baseline_id = ${nextBaselineId}::uuid
                         AND i.spec_id = (SELECT sv.spec_id FROM spec_version sv
                                           WHERE sv.id = t.source_spec_version_id)),
                     t.source_spec_version_id)
                 END,
                 rebrief_required_at = NULL,
                 updated_at = now()
           WHERE t.id = ${task.id}
        `);
      }

      if (input.dependsOnKeys != null) {
        // **보관한 작업에는 의존을 걸지 않는다**(REQ-API-286) — 보관할 때 옮기거나 푼 의존이 이 길로 되살아나면
        // 기다리는 작업이 영영 막힌다. 대신할 작업이 있으면 그 키를 알려 준다
        if (input.dependsOnKeys.length > 0) {
          const { rows: gone } = await tx.execute<{
            key: string;
            superseded_by: string | null;
          }>(sql`
            SELECT t.key, sup.key AS superseded_by
              FROM task t LEFT JOIN task sup ON sup.id = t.superseded_by_task_id
             WHERE t.project_id = ${input.projectId} AND t.archived_at IS NOT NULL
               AND t.key = ANY(${sqlArray(input.dependsOnKeys, 'text')})
          `);
          if (gone.length > 0) {
            throw new NervError(NERV_ERROR.PRECONDITION, msg('error.task.depends_on_archived'), {
              kind: 'depends_on_archived',
              archived: gone.map((g) => g.key),
              superseded_by: Object.fromEntries(
                gone.filter((g) => g.superseded_by !== null).map((g) => [g.key, g.superseded_by]),
              ),
            });
          }
        }
        await tx.execute(sql`DELETE FROM task_dependency WHERE task_id = ${task.id}`);
        for (const key of input.dependsOnKeys) {
          await tx.execute(sql`
            INSERT INTO task_dependency (task_id, depends_on_task_id)
            SELECT ${task.id}, id FROM task WHERE project_id = ${input.projectId} AND key = ${key}
            ON CONFLICT DO NOTHING
          `);
        }
      }

      // 승격 판정 — backlog 에서만 올라간다. 이미 진행 중인 작업의 상태를 여기서 되돌리지 않는다.
      let promoted = false;
      // 자리표시자는 빈 것이다(REQ-API-131) — 임포트된 Task 의 제목만 고쳐도 ready 로 튀던 자리
      const complete = Object.values(merged).every((v) => isDelegationFilled(v));
      if (task.status === 'backlog' && complete) {
        const blocking = await this.pendingDependencies(tx, task.id);
        if (blocking.length === 0) {
          await tx.execute(sql`UPDATE task SET status = 'ready' WHERE id = ${task.id}`);
          promoted = true;
          await emit({
            type: NERV_EVENT.TASK_READY,
            projectId: input.projectId,
            subjectType: 'task',
            subjectId: task.id,
            actorUserId: input.userId,
            isAgent: false,
            fromState: 'backlog',
            toState: 'ready',
          });
        }
      }

      if (!promoted) {
        await emit({
          type: NERV_EVENT.TASK_UPDATED,
          projectId: input.projectId,
          subjectType: 'task',
          subjectId: task.id,
          subjectKey: task.key,
          actorUserId: input.userId,
          isAgent: false,
        });
      }

      return {
        task_id: task.id,
        key: task.key,
        status: promoted ? 'ready' : task.status,
        delegation_complete: complete,
        // 아직 빈 칸과 새 지문 — 이어서 채울 때 다시 읽지 않아도 된다(REQ-API-282)
        delegation_missing: briefMissing(merged),
        brief_hash: briefHash(merged),
      };
    });
  }

  /**
   * **작업 보관**(2026-10-10 · 사람 결정 · REQ-API-284 · 286 · EP-TASK-10 · `nerv_task_update` 의 `archive`).
   *
   * 진행하지 않기로 한 작업을 정리할 길이 없었다. clemvion 에이전트가 위임 명세를 비운 채 만든 작업을 같은 내용으로
   * 다시 만들었고, 옛것 셋이 백로그에 남았다(CLE-T-V54M21 · 2K6CDJ · CYS6YF). 보관은 상태와 따로 간다.
   *
   * - **사람**은 끝나지 않았고 살아 있는 클레임이 없는 작업을 보관한다. 사유는 넷이고, `duplicate`·`superseded` 는
   *   대신할 작업을, `obsolete`·`wont_do` 는 메모를 반드시 받는다.
   * - **에이전트**는 시작한 적 없는 작업(클레임도 증적도 없다)을 대신할 작업과 함께(`duplicate`·`superseded`)만
   *   보관한다. 사람이 시작한 일을 에이전트가 치우면 그 판단을 아무도 보지 않는다.
   * - 이 작업을 기다리던 의존은 대신할 작업으로 옮긴다. 대신할 작업이 없으면 풀린 것으로 본다(보관한 작업은 끝나지
   *   않는다 — 그대로 두면 기다리던 작업이 영영 막힌다).
   */
  async archive(input: {
    projectId: string;
    taskKey: string;
    actor: { userId: string; isAgent: boolean; sessionId?: string | null };
    reason: string;
    supersededBy?: string | null;
    note?: string | null;
  }): Promise<Record<string, unknown>> {
    const reason = assertVocab([input.reason], TASK_ARCHIVE_REASONS, 'reason')[0] ?? '';
    const replaced = (TASK_ARCHIVE_REPLACED_REASONS as readonly string[]).includes(reason);
    const note = (input.note ?? '').trim() === '' ? null : (input.note ?? '').trim();
    if (note !== null && note.length > TASK_ARCHIVE_NOTE_MAX) {
      throw new NervError(NERV_ERROR.PRECONDITION, msg('error.mcp.invalid_input'), {
        kind: 'invalid_input',
        field: 'note',
        max_length: TASK_ARCHIVE_NOTE_MAX,
      });
    }
    const supersededRef = (input.supersededBy ?? '').trim();
    if (replaced && supersededRef === '') {
      throw new NervError(NERV_ERROR.PRECONDITION, msg('error.task.archive_needs_replacement'), {
        kind: 'invalid_input',
        field: 'superseded_by',
        reason,
      });
    }
    if (!replaced && note === null) {
      throw new NervError(NERV_ERROR.PRECONDITION, msg('error.task.archive_needs_note'), {
        kind: 'invalid_input',
        field: 'note',
        reason,
      });
    }
    // 에이전트는 대신할 작업이 있는 사유만 쓴다 — "하지 않겠다" 는 판단은 사람이 진다
    if (input.actor.isAgent && !replaced) {
      throw humanOnlyArchive('reason');
    }

    return this.events.transact(async (tx, emit) => {
      const { rows } = await tx.execute<{
        id: string;
        key: string;
        status: string;
        archived_at: unknown;
        source_requirement_id: string | null;
      }>(sql`
        SELECT t.id, t.key, t.status::text AS status, t.archived_at, t.source_requirement_id
          FROM task t
         WHERE t.project_id = ${input.projectId} AND ${taskMatch(input.taskKey)} FOR UPDATE
      `);
      const task = rows[0];
      if (task === undefined) {
        throw new NervError(NERV_ERROR.PRECONDITION, msg('error.task.not_found'), {
          kind: 'not_found',
          task: input.taskKey,
        });
      }
      // 이미 보관한 작업은 그대로 둔다 — 다시 쓰면 처음 보관한 시각과 사람이 덮인다(스펙 보관과 같은 규칙)
      if (task.archived_at != null) {
        return { task_id: task.id, key: task.key, archived: true, unchanged: true };
      }
      if (task.status === 'done') {
        throw new NervError(NERV_ERROR.PRECONDITION, msg('error.task.archive_done'), {
          kind: 'done_is_final',
        });
      }
      // 리스가 끝난 클레임은 먼저 회수한다 — 클레임과 같은 순서다. 회수하지 않으면 화면은 [보관]을 열어 두는데
      // (살아 있는 클레임이 없다) 서버는 만료된 행을 보고 매번 release_required 로 거절한다
      await this.claims.reclaimExpired(tx, emit, input.projectId);
      // 쥔 사람이 있으면 먼저 놓는다 — 보관한 작업에 산 클레임이 남으면 그 세션은 없는 일을 계속한다
      const claim = await this.activeClaimOf(tx, task.id);
      if (claim !== undefined) {
        throw new NervError(NERV_ERROR.PRECONDITION, msg('error.task.release_required'), {
          kind: 'release_required',
          task_id: task.id,
          claim_id: claim.id,
        });
      }
      if (input.actor.isAgent) {
        const { rows: started } = await tx.execute<{ claims: number; evidence: number }>(sql`
          SELECT (SELECT count(*)::int FROM claim WHERE task_id = ${task.id}) AS claims,
                 (SELECT count(*)::int FROM evidence WHERE task_id = ${task.id}) AS evidence
        `);
        if ((started[0]?.claims ?? 0) > 0 || (started[0]?.evidence ?? 0) > 0) {
          throw humanOnlyArchive('started');
        }
      }

      let replacement: { id: string; key: string } | null = null;
      if (supersededRef !== '') {
        const { rows: target } = await tx.execute<{
          id: string;
          key: string;
          archived_at: unknown;
        }>(sql`
          SELECT t.id, t.key, t.archived_at FROM task t
           WHERE t.project_id = ${input.projectId} AND ${taskMatch(supersededRef)}
           -- 대신할 작업을 그 사이 누가 보관하지 못하게 잡아 둔다 — 보관한 작업을 가리키면 기다리던 의존이 풀려 버린다
           FOR SHARE
        `);
        const found = target[0];
        if (found === undefined) {
          throw new NervError(NERV_ERROR.PRECONDITION, msg('error.task.not_found'), {
            kind: 'not_found',
            field: 'superseded_by',
            task: supersededRef,
          });
        }
        if (found.id === task.id) {
          throw new NervError(NERV_ERROR.PRECONDITION, msg('error.mcp.invalid_input'), {
            kind: 'invalid_input',
            field: 'superseded_by',
            reason: 'self',
          });
        }
        // 보관한 작업으로 대신하면 의존이 다시 보관한 작업에 걸린다 — 살아 있는 작업을 가리킨다
        if (found.archived_at != null) {
          throw new NervError(NERV_ERROR.PRECONDITION, msg('error.task.archive_target_archived'), {
            kind: 'superseded_by_archived',
            superseded_by: found.key,
          });
        }
        replacement = { id: found.id, key: found.key };
      }

      await tx.execute(sql`
        UPDATE task
           SET archived_at = now(), archive_reason = ${reason}::task_archive_reason,
               archive_note = ${note}, superseded_by_task_id = ${replacement?.id ?? null},
               archived_by_user_id = ${input.actor.userId},
               archived_by_session_id = ${input.actor.isAgent ? (input.actor.sessionId ?? null) : null},
               updated_at = now()
         WHERE id = ${task.id}
      `);

      // **기다리던 의존을 옮긴다**(REQ-API-286) — 대신할 작업이 있으면 그리로, 없으면 푼다. 옮기면 고리가 생기는
      // 의존(대신할 작업이 이미 그 작업을 기다린다 · 대신할 작업 자신)은 옮기지 않고 푼다 — 고리가 생기면 둘 다
      // 영영 큐에 오르지 못한다
      const { rows: dependents } = await tx.execute<{
        task_id: string;
        key: string;
        kind: string;
      }>(sql`
        SELECT d.task_id, t.key, d.kind::text AS kind FROM task_dependency d JOIN task t ON t.id = d.task_id
         WHERE d.depends_on_task_id = ${task.id} ORDER BY t.key
      `);
      const moved: string[] = [];
      const released: string[] = [];
      if (replacement !== null) {
        const { rows: upstream } = await tx.execute<{ id: string }>(sql`
          WITH RECURSIVE up AS (
            SELECT depends_on_task_id AS id FROM task_dependency WHERE task_id = ${replacement.id}
            UNION
            SELECT d.depends_on_task_id FROM task_dependency d JOIN up ON d.task_id = up.id
          )
          SELECT id FROM up
        `);
        const waitedOn = new Set(upstream.map((u) => u.id));
        for (const d of dependents) {
          if (d.task_id === replacement.id || waitedOn.has(d.task_id)) {
            released.push(d.key);
            continue;
          }
          await tx.execute(sql`
            INSERT INTO task_dependency (task_id, depends_on_task_id, kind)
            VALUES (${d.task_id}, ${replacement.id}, ${d.kind}::dependency_kind)
            ON CONFLICT DO NOTHING
          `);
          moved.push(d.key);
        }
      } else {
        released.push(...dependents.map((d) => d.key));
      }
      await tx.execute(sql`DELETE FROM task_dependency WHERE depends_on_task_id = ${task.id}`);

      await emit({
        type: NERV_EVENT.TASK_ARCHIVED,
        projectId: input.projectId,
        subjectType: 'task',
        subjectId: task.id,
        subjectKey: task.key,
        actorUserId: input.actor.userId,
        actorSessionId: input.actor.isAgent ? (input.actor.sessionId ?? null) : null,
        isAgent: input.actor.isAgent,
        payload: {
          reason,
          ...(replacement === null ? {} : { superseded_by: replacement.key }),
          ...(moved.length === 0 ? {} : { dependencies_moved: moved }),
          ...(released.length === 0 ? {} : { dependencies_released: released }),
        },
      });
      // 보관한 작업은 구현 현황에 들지 않는다 — 요구사항의 축을 다시 센다
      await this.refreshImplStatus(tx, task.source_requirement_id);
      return {
        task_id: task.id,
        key: task.key,
        archived: true,
        archive_reason: reason,
        superseded_by: replacement?.key ?? null,
        dependencies_moved: moved,
        dependencies_released: released,
      };
    });
  }

  /**
   * **보관 복원**(2026-10-10 · REQ-API-285 · EP-TASK-11) — 사람만 한다. 상태는 보관하기 전 그대로다. 보관할 때 옮기거나
   * 푼 의존은 되돌리지 않는다 — 그 사이 대신할 작업에 걸린 의존이 진짜일 수 있어서, 다시 걸지는 사람이 정한다
   */
  async restore(input: {
    projectId: string;
    taskKey: string;
    actor: { userId: string; isAgent: boolean };
  }): Promise<Record<string, unknown>> {
    if (input.actor.isAgent) throw humanOnlyArchive('restore');
    return this.events.transact(async (tx, emit) => {
      const { rows } = await tx.execute<{
        id: string;
        key: string;
        status: string;
        archived_at: unknown;
        source_requirement_id: string | null;
      }>(sql`
        SELECT t.id, t.key, t.status::text AS status, t.archived_at, t.source_requirement_id
          FROM task t
         WHERE t.project_id = ${input.projectId} AND ${taskMatch(input.taskKey)} FOR UPDATE
      `);
      const task = rows[0];
      if (task === undefined) {
        throw new NervError(NERV_ERROR.PRECONDITION, msg('error.task.not_found'), {
          kind: 'not_found',
          task: input.taskKey,
        });
      }
      if (task.archived_at == null) {
        return { task_id: task.id, key: task.key, archived: false, unchanged: true };
      }
      await tx.execute(sql`
        UPDATE task
           SET archived_at = NULL, archive_reason = NULL, archive_note = NULL,
               superseded_by_task_id = NULL, archived_by_user_id = NULL,
               archived_by_session_id = NULL, updated_at = now()
         WHERE id = ${task.id}
      `);
      // **기준이 그 사이 밀려났으면 재브리핑 표시를 다시 단다** — 보관한 동안에는 표시를 달지 않았다(REQ-API-286).
      // 달지 않으면 복원한 작업은 작업 큐에서 빠진 채(기준이 승인본이 아니다) 화면에 [다시 브리핑]도 없다
      const { rows: rebriefed } = await tx.execute<{ id: string }>(sql`
        UPDATE task t SET rebrief_required_at = now()
         WHERE t.id = ${task.id} AND t.rebrief_required_at IS NULL AND t.baseline_id IS NULL
           AND t.status NOT IN ('done', 'blocked')
           AND EXISTS (SELECT 1 FROM spec_version sv
                        WHERE sv.id = t.source_spec_version_id AND sv.status = 'superseded')
        RETURNING t.id
      `);
      if (rebriefed.length > 0) {
        await emit({
          type: NERV_EVENT.TASK_REBRIEF_REQUIRED,
          projectId: input.projectId,
          subjectType: 'task',
          subjectId: task.id,
          subjectKey: task.key,
          actorUserId: input.actor.userId,
          isAgent: false,
        });
      }
      await emit({
        type: NERV_EVENT.TASK_RESTORED,
        projectId: input.projectId,
        subjectType: 'task',
        subjectId: task.id,
        subjectKey: task.key,
        actorUserId: input.actor.userId,
        isAgent: false,
      });
      await this.refreshImplStatus(tx, task.source_requirement_id);
      return { task_id: task.id, key: task.key, archived: false, status: task.status };
    });
  }

  /**
   * 위임 명세 4요소 검증 — backlog·blocked 밖으로 나가려면 전부 채워져야 한다(§4.1).
   * CHECK 제약이 DB 에서 막지만, 거부 사유를 **누락 요소 이름으로** 돌려주는 것은 여기 몫이다.
   */
  assertDelegationSpec(task: {
    goal_md: string | null;
    output_format_md: string | null;
    tools_sources_md: string | null;
    boundaries_md: string | null;
  }): void {
    const missing = (
      [
        ['goal_md', text('task.field.goal')],
        ['output_format_md', text('task.field.output_format')],
        ['tools_sources_md', text('task.field.tools_sources')],
        ['boundaries_md', text('task.field.boundaries')],
      ] as const
    )
      .filter(([field]) => !isDelegationFilled(task[field]))
      .map(([field, label]) => ({ field, label }));

    if (missing.length > 0) {
      throw new NervError(
        NERV_ERROR.PRECONDITION,
        msg('error.task.delegation_incomplete', {
          missing: missing.map((m) => m.label).join(', '),
        }),
        { kind: 'delegation_spec_incomplete', missing },
      );
    }
  }

  /**
   * 원자적 클레임 — spec-workflow §4.3 의사코드의 직역.
   *
   *   0) 대상 행 FOR UPDATE 잠금        — 중복 클레임을 DB 레벨에서 차단
   *   1) 만료 리스 회수                  — 비교 대상을 살아있는 클레임으로 좁힌다
   *   2) 두 축(스펙·파일)으로 겹침 계산
   *   3) block 이 하나라도 있으면 롤백
   *   4) 조건부 UPDATE ... WHERE status='ready' — 경쟁에서 진 쪽은 affected=0 으로 판별
   *
   * 4단계가 핵심이다. FOR UPDATE 로 직렬화하더라도 조건부 UPDATE 가 없으면 먼저 커밋한 쪽의
   * 전이를 두 번째가 덮어쓴다. 이 두 겹 + 부분 unique(claim_task_active_uq)가 "중복 클레임 0건"이다.
   */
  /**
   * 참조(`CLV-T-…` 키 또는 UUID)를 Task UUID 로 바꾼다(§1.4b).
   *
   * 사람과 화면과 로그가 쓰는 것은 키인데 도구는 UUID 만 받고 있었다 — 에이전트가 화면에서
   * 본 값을 그대로 넣으면 "없는 작업"이 된다. 형태로 갈라 둘 다 받는다.
   */
  // 리뷰 제출도 같은 해소를 쓴다(2026-09-28 · REQ-API-238) — 키를 주면 22P02, 남의 프로젝트 UUID 는 통과하던 자리다
  async resolveTaskId(tx: Tx, projectId: string, ref: string): Promise<string> {
    const parsed = entityRef(ref);
    // **UUID 도 프로젝트 안에서 해소한다.** 예전에는 UUID 면 그대로 돌려줬고, 그래서
    // `claim` 의 FOR UPDATE 조회가 남의 프로젝트 Task 를 잠그고 그 프로젝트 id 로
    // 클레임·이벤트를 적었다(`transition` 은 같은 파일에서 이미 경계를 보고 있었다).
    const { rows } = await tx.execute<{ id: string }>(
      parsed.id !== null
        ? sql`SELECT id FROM task WHERE project_id = ${projectId} AND id = ${parsed.id}`
        : sql`SELECT id FROM task WHERE project_id = ${projectId} AND key = ${parsed.key ?? ''}`,
    );
    const found = rows[0]?.id;
    if (found === undefined) {
      throw new NervError(NERV_ERROR.PRECONDITION, msg('error.task.not_found'), {
        kind: 'not_found',
        task: ref,
      });
    }
    return found;
  }

  /** scope 의 스펙 참조를 UUID 로 — 키와 UUID 를 섞어 줘도 된다(§1.4b). */
  private async resolveSpecIds(tx: Tx, projectId: string, refs: string[]): Promise<string[]> {
    const out: string[] = [];
    for (const ref of refs) {
      const parsed = entityRef(ref);
      if (parsed.id !== null) {
        out.push(parsed.id);
        continue;
      }
      if (parsed.key === null) continue;
      const { rows } = await tx.execute<{ id: string }>(
        sql`SELECT id FROM spec WHERE project_id = ${projectId} AND key = ${parsed.key}`,
      );
      const found = rows[0]?.id;
      if (found === undefined) {
        throw new NervError(NERV_ERROR.PRECONDITION, msg('error.spec.not_found'), {
          kind: 'not_found',
          spec: parsed.key,
        });
      }
      out.push(found);
    }
    return out;
  }

  /**
   * **플랜 승인 게이트**(G2 · D-06 ② — spec-workflow §5 표 · REQ-API-095).
   *
   * 조건은 정본이 정한 둘이다: **파생 Task 4건 이상**이거나 **T3 티어 스펙에서 나온 작업**.
   * 위치도 정본이 정한 자리다 — `ready → claimed`, 즉 **착수 전**이다. 코드 2,000줄이
   * 쓰이기 전 설계 단계에서 잡자는 것이 이 게이트의 값어치다.
   *
   * **fail-open 이다**(같은 표): 판정이 실패하면 막지 않고 통과시키되 그 사실을 남긴다.
   * 게이트가 죽었다고 일이 멈추면, 다음에 사람이 하는 일은 게이트를 끄는 것이다.
   *
   * 기준 버전이 없는 작업은 판단할 근거가 없으므로 게이트도 걸지 않는다.
   */
  private async assertPlanApproved(input: ClaimInput): Promise<void> {
    // 참조를 여기서 한 번 더 푼다(키·UUID 둘 다) — 권위 있는 해소는 트랜잭션 안에 그대로
    // 있으므로, 여기서 못 찾으면 조용히 지나가고 그쪽이 제대로 된 오류를 낸다.
    const parsed = entityRef(input.taskId);
    const { rows: taskRows } = await this.db.execute<{
      id: string;
      project_id: string;
      source_spec_version_id: string | null;
      archived: boolean;
    }>(
      parsed.id !== null
        ? sql`SELECT id, project_id, source_spec_version_id, archived_at IS NOT NULL AS archived
                FROM task WHERE project_id = ${input.projectId} AND id = ${parsed.id}`
        : sql`SELECT id, project_id, source_spec_version_id, archived_at IS NOT NULL AS archived
                FROM task WHERE project_id = ${input.projectId} AND key = ${parsed.key ?? ''}`,
    );
    const task = taskRows[0];
    if (task === undefined) return; // 없는 작업은 트랜잭션 안에서 제대로 거절된다
    // **보관한 작업에는 계획 승인 카드를 만들지 않는다**(REQ-API-286) — 카드는 트랜잭션 밖에서 먼저 만들어지므로,
    // 여기서 멈추지 않으면 잡을 수 없는 작업의 결재가 받은 요청에 남는다. 거절은 트랜잭션 안의 판정이 한다
    if (task.archived) return;
    const taskId = task.id;

    const gate = await this.planGate({
      projectId: task.project_id,
      taskId,
      sourceSpecVersionId: task.source_spec_version_id,
    });
    if (!gate.required) return;

    // 카드를 **먼저 만든다** — 거절만 하고 결재를 만들지 않으면 사람이 승인할 자리가 없다.
    // `request()` 는 같은 대상에 두 장을 만들지 않으므로 다시 클레임해도 카드는 하나다.
    const card = await this.approvals.request({
      projectId: task.project_id,
      subjectType: 'plan',
      subjectId: taskId,
      requestedByUserId: input.userId,
      // 막힌 것은 이 세션이다 — 승인이 나면 그 사실이 하트비트로 여기로 온다(REQ-API-133)
      requestedBySessionId: input.sessionId ?? null,
    });
    throw new NervError(NERV_ERROR.PRECONDITION, msg('error.task.plan_approval_required'), {
      kind: 'plan_approval_required',
      approval_id: card.approval_id,
      reason: gate.reason,
    });
  }

  private async planGate(input: {
    projectId: string;
    taskId: string;
    sourceSpecVersionId: string | null;
  }): Promise<{ required: boolean; reason: string | null }> {
    if (input.sourceSpecVersionId === null) return { required: false, reason: null };
    try {
      // 이미 승인된 플랜이 있으면 통과한다 — 게이트는 한 번 지나면 다시 서지 않는다
      const { rows: approved } = await this.db.execute<{ id: string }>(sql`
        SELECT id FROM approval
         WHERE project_id = ${input.projectId} AND subject_type = 'plan'::approval_subject_type
           AND subject_id = ${input.taskId} AND decision = 'approve'::approval_decision
         LIMIT 1
      `);
      if (approved.length > 0) return { required: false, reason: null };

      const { rows } = await this.db.execute<{ siblings: number; tier: string | null }>(sql`
        -- 보관한 작업은 형제로 세지 않는다(REQ-API-286) — 같은 작업을 다시 만든 중복이 계획 승인을 부른다
        SELECT (SELECT count(*)::int FROM task t
                 WHERE t.source_spec_version_id = ${input.sourceSpecVersionId}
                   AND t.archived_at IS NULL) AS siblings,
               -- 티어는 열이 아니라 **승인 경로가 남긴 이벤트**에 있다(append-only).
               -- 판정 시점의 값을 그대로 읽는 것이라 다시 계산하는 것보다 정확하다.
               (SELECT e.payload->>'gate_tier' FROM event e
                 WHERE e.subject_type = 'spec_version' AND e.subject_id = ${input.sourceSpecVersionId}
                   AND e.payload ? 'gate_tier'
                 ORDER BY e.occurred_at DESC LIMIT 1) AS tier
      `);
      const siblings = rows[0]?.siblings ?? 0;
      const tier = rows[0]?.tier ?? null;
      if (siblings >= PLAN_APPROVAL_SIBLINGS) {
        return { required: true, reason: 'derived_tasks' };
      }
      if (tier === 'T3') return { required: true, reason: 'tier_t3' };
      return { required: false, reason: null };
    } catch (error) {
      // **통과 + 기록**(fail-open · D-14). 막지 않는 대신 왜 판정하지 못했는지를 남긴다 —
      // 2026-09-07 까지 그 "기록" 이 로그 한 줄이었고, `gate.failopen` 은 카탈로그에만
      // 있고 내는 곳이 없었다. 게이트가 판정하지 못한 채 통과시킨 것은 **감사가 알아야
      // 할 사실**이다: 그것이 fail-open 을 허용하는 조건이었다(D-14 — 통과·관측·격상).
      this.logger.warn(`플랜 승인 게이트 판정 실패 — task=${input.taskId}: ${String(error)}`);
      const recorded = await this.events
        .transact(async (_tx, emit) => {
          await emit({
            type: NERV_EVENT.GATE_FAILOPEN,
            projectId: input.projectId,
            subjectType: 'task',
            subjectId: input.taskId,
            actorUserId: null,
            isAgent: false,
            payload: { gate: FAILOPEN_GATE.PLAN_APPROVAL, error: String(error) },
          });
          return true;
        })
        // 기록에 실패해도 통과는 통과다 — fail-open 의 뜻이 그것이다
        .catch((emitError: unknown) => {
          this.logger.warn(`fail-open 기록 실패: ${String(emitError)}`);
          return false;
        });
      // 남긴 직후 격상을 본다(2026-10-15 · REQ-API-319) — 실패해도 던지지 않는다
      if (recorded) await this.failopen.afterFailopen(input.projectId);
      return { required: false, reason: null };
    }
  }

  async claim(input: ClaimInput): Promise<ClaimResult> {
    // **상한을 넘기면 거절한다 — 조용히 깎지 않는다**(2026-09-07 · REQ-API-127).
    //
    // 리스 길이는 "자동 회수까지 얼마나 기다리는가" 이고 그것은 조정 규칙이다(D-04).
    // 부른 쪽이 24시간을 달라고 했는데 서버가 말없이 30분으로 바꾸면, 그 세션은 자기
    // 리스가 24시간이라고 믿은 채로 회수당한다 — REQ-API-112 가 막은 "조용한 변환" 이다.
    // 판정이 여기 있는 이유는 표면이 둘이기 때문이다: zod 와 도구 스키마가 각자 막아도
    // 서비스를 직접 부르는 경로(임포터·테스트·다음 표면)는 그 밖이다.
    const ttl = input.leaseSeconds ?? LEASE_TTL_SECONDS;
    if (ttl > LEASE_TTL_SECONDS) {
      throw new NervError(
        NERV_ERROR.PRECONDITION,
        msg('error.claim.lease_too_long', { max: LEASE_TTL_SECONDS }),
        {
          kind: 'invalid_input',
          field: 'lease_seconds',
          max: LEASE_TTL_SECONDS,
        },
      );
    }

    // **플랜 승인 게이트는 트랜잭션 밖이다**(G2 · D-06 ② · REQ-API-095).
    //
    // 안에서 카드를 만들고 던지면 **그 카드도 함께 롤백된다** — 거절만 남고 승인할 자리는
    // 없어 그 작업이 영영 막힌다. 같은 함정을 아래 차단 판정이 이미 적어 두고 있다
    // ("차단도 사실이므로 기록한다. 롤백되므로 이 이벤트는 별도 트랜잭션에서 남긴다").
    //
    // 권위 있는 상태 검사는 그대로 트랜잭션 안에 있다 — 여기서는 **게이트만** 본다.
    await this.assertPlanApproved(input);

    try {
      return await this.claimInTx(input, ttl);
    } catch (error) {
      // **차단도 사실이다**(2026-09-07 · REQ-API-128). 위 주석이 "차단도 사실이므로
      // 기록한다 · 롤백되므로 별도 트랜잭션에서 남긴다" 고 적어 두었는데 **그 별도
      // 트랜잭션이 없었다** — `claim.conflict_blocked` 는 알림 카탈로그에 critical 로
      // 올라 있고 화면 무효화 맵에도 있는데 **내는 곳이 0** 이었다. 막힌 쪽은 409 로
      // 알지만, 알아야 할 사람은 **먼저 잡고 있던 쪽**이다: 자기 범위에 남이 부딪혔다는
      // 사실을 모르면 조정이 일어나지 않는다.
      if (error instanceof NervError && error.code === NERV_ERROR.CONFLICT_SCOPE) {
        const details = error.details as { task_id?: string; overlaps?: unknown };
        // **기록이 원래 오류를 덮지 않는다**(2026-09-10 · REQ-API-156). 주체는 `event.subject_id`
        // 가 `uuid` 열이라 **해소된 id 여야 한다** — 대체값이 `input.taskId` 였고 그것은 키일 수
        // 있어서, 키로 부른 클레임이 겹침에 걸리면 이 자리가 `22P02` 로 터졌다. 그리고 여기는
        // `catch` 안이라 그 터짐이 **`CONFLICT_SCOPE` 를 통째로 대체한다**: 막힌 쪽은 "겹쳤다"
        // 대신 캐스팅 오류를 받고, 기록도 남지 않는다. 던진 자리가 언제나 해소된 `task_id` 를
        // 싣지만(§1.4b) 그것을 기대로 두지 않는다 — 없으면 기록만 건너뛰고, 남기다 실패해도
        // 삼킨다. 이 경로에서 사람이 알아야 할 사실은 **겹쳤다는 것**이다.
        const subjectId = details.task_id;
        if (subjectId === undefined) {
          this.logger.warn(`클레임 차단 기록 생략 — 주체 id 없음: task=${input.taskId}`);
        } else {
          await this.events
            .transact(async (_tx, emit) =>
              emit({
                type: NERV_EVENT.CLAIM_CONFLICT_BLOCKED,
                projectId: input.projectId,
                subjectType: 'task',
                subjectId,
                actorUserId: input.userId,
                actorSessionId: input.sessionId,
                isAgent: input.sessionId !== null,
                payload: { overlaps: details.overlaps ?? [] },
              }),
            )
            .catch((emitError: unknown) => {
              this.logger.warn(`클레임 차단 기록 실패: ${String(emitError)}`);
            });
        }
      }
      throw error;
    }
  }

  /** 클레임의 트랜잭션 본체 — 차단 이벤트를 밖에서 남기려고 갈랐다(위 주석) */
  private async claimInTx(input: ClaimInput, ttl: number): Promise<ClaimResult> {
    return this.events.transact(async (tx, emit) => {
      // 0) 대상 행 잠금 — 키로 왔으면 먼저 UUID 로 바꾼다(§1.4b)
      const taskId = await this.resolveTaskId(tx, input.projectId, input.taskId);
      // scope 의 스펙도 같은 규칙이다 — 키로 선언해도 겹침 판정이 UUID 로 돌아야 한다.
      // 여기서 안 풀면 `::uuid[]` 캐스팅에서 22P02 가 나고, 그건 "못 찾았다"가 아니라 500 이다.
      const scope = {
        ...input.scope,
        specIds: await this.resolveSpecIds(tx, input.projectId, input.scope.specIds),
      };
      const { rows: taskRows } = await tx.execute<{
        id: string;
        status: string;
        project_id: string;
        source_requirement_id: string | null;
        source_spec_version_id: string | null;
        goal_md: string | null;
        output_format_md: string | null;
        tools_sources_md: string | null;
        boundaries_md: string | null;
        archived_at: unknown;
      }>(sql`SELECT * FROM task WHERE id = ${taskId} FOR UPDATE`);

      const task = taskRows[0];
      if (task === undefined) {
        throw new NervError(NERV_ERROR.PRECONDITION, msg('error.task.not_found'), {
          kind: 'not_found',
          task_id: taskId,
        });
      }
      // **보관한 작업은 잡지 않는다**(2026-10-10 · REQ-API-286) — 대신할 작업이 있으면 그리로 가라고 알린다
      await this.assertNotArchived(tx, taskId);

      // 같은 세션의 재호출은 기존 클레임을 그대로 돌려준다(멱등 — agent-integration §2.3)
      const existing = await this.findOwnActiveClaim(tx, taskId, input.sessionId);
      if (existing !== null) {
        return {
          claimId: existing.claim_id,
          leaseExpiresAt: existing.lease_expires_at,
          warnings: [],
          replayed: true,
          reclaimed: false,
          status: task.status,
        };
      }

      // 1) 만료 리스 회수 — **상태 검사보다 먼저** 한다.
      //
      // spec-workflow §4.3 의사코드는 status 검사(0) 뒤에 회수(1)를 둔다. 그 순서면 리스가
      // 막 만료된 Task 는 여전히 'claimed' 이라 not_ready 로 거부되고, 워커의 lease-reaper 가
      // 돌 때까지 아무도 잡을 수 없다 — 워커가 지연되거나 죽어 있으면 그대로 멈춘다.
      // D-13 의 "사람 개입 0회"는 그 창을 허용하지 않으므로 회수를 앞으로 당긴다.
      // 회수 자체는 이 트랜잭션 안에서 일어나므로 원자성은 그대로다.
      await this.claims.reclaimExpired(tx, emit, task.project_id);

      const { rows: fresh } = await tx.execute<{ status: string }>(
        sql`SELECT status::text AS status FROM task WHERE id = ${taskId}`,
      );
      const status = fresh[0]?.status ?? task.status;
      // **되찾기**(2026-09-28 · 사람 결정 · REQ-API-228). 살아 있는 클레임이 없는 `claimed`·`in_progress`·
      // `in_review` 는 상태 그대로 다시 잡는다. 회수가 `in_review` 를 되돌리지 않아서, 리뷰까지 마친 Task 가
      // 클레임을 잃으면 세션은 `done` 으로도 못 가고(`no_active_claim`) 다시 잡지도 못했다(`not_ready`) —
      // 서버는 `reclaimable: true` 라고 답하면서 클레임을 거절했다. 살아 있는 클레임이 남아 있으면(남의 세션)
      // 지금처럼 `not_ready` 다. 위의 회수가 만료된 것을 이미 닫았으므로 남은 활성 클레임은 살아 있다.
      const reclaim =
        (TASK_RECLAIMABLE_STATUSES as readonly string[]).includes(status) &&
        (await this.activeClaimOf(tx, taskId)) === undefined;
      if (status !== 'ready' && !reclaim) {
        throw new NervError(NERV_ERROR.PRECONDITION, msg('error.task.not_ready', { status }), {
          kind: 'not_ready',
          status,
        });
      }
      this.assertDelegationSpec(task);
      await this.assertBasisLive(tx, {
        specVersionId: task.source_spec_version_id,
        requirementId: task.source_requirement_id,
      });

      // 2) 겹침 계산
      const overlaps = await this.claims.detectOverlaps(tx, {
        projectId: task.project_id,
        sessionId: input.sessionId,
        scope,
        sourceRequirementId: task.source_requirement_id,
      });

      // 3) 차단 판정 — 같은 스펙 문서를 두 세션이 동시 개정하는 경우로 한정
      const blocking = overlaps.filter((o) => o.severity === 'block');
      if (blocking.length > 0) {
        // 차단도 사실이므로 기록한다. 롤백되므로 이 이벤트는 별도 트랜잭션에서 남긴다.
        this.logger.warn(`클레임 차단 — task=${taskId} 겹침 ${blocking.length}건`);
        throw new NervError(NERV_ERROR.CONFLICT_SCOPE, msg('error.claim.scope_conflict'), {
          kind: 'scope_conflict',
          task_id: taskId,
          overlaps: blocking.map(toDetail),
        });
      }

      // 4) 조건부 전이 — 경쟁에서 진 세션은 여기서 0행으로 판별된다. 되찾기는 상태를 그대로 두고 위임
      // 세션만 바꾼다(같은 Task 의 활성 클레임은 하나 — `claim_task_active_uq` 가 겹친 되찾기를 막는다)
      const { rows: updated } = await tx.execute<{ id: string }>(sql`
        UPDATE task
           SET status = ${reclaim ? sql`status` : sql`'claimed'`},
               assignee_user_id = COALESCE(assignee_user_id, ${input.userId}),
               delegate_session_id = ${input.sessionId}
         WHERE id = ${taskId} AND status = ${status}::task_status
        RETURNING id
      `);
      if (updated.length === 0) {
        throw new NervError(NERV_ERROR.PRECONDITION, msg('error.claim.taken'), {
          kind: 'lost_race',
        });
      }

      const claim = await this.claims.insertClaim(tx, {
        projectId: task.project_id,
        taskId: taskId,
        sessionId: input.sessionId,
        userId: input.userId,
        scope,
        ttlSeconds: ttl,
      });

      // 구현 축은 파생값이다(D-03) — 클레임이 `unimplemented → in_progress` 를 만든다
      await this.refreshImplStatus(tx, task.source_requirement_id);

      await emit({
        type: NERV_EVENT.TASK_CLAIMED,
        projectId: task.project_id,
        subjectType: 'task',
        subjectId: taskId,
        actorUserId: input.userId,
        actorSessionId: input.sessionId,
        isAgent: input.sessionId !== null,
        fromState: status,
        toState: reclaim ? status : 'claimed',
        ...(reclaim ? { payload: { reclaimed: true } } : {}),
      });

      // warn 은 통과시키되 양쪽 세션·담당자에게 알린다(§4.4 단계 3 이후)
      for (const overlap of overlaps.filter((o) => o.severity === 'warn')) {
        await emit({
          type: NERV_EVENT.CLAIM_CONFLICT_WARN,
          projectId: task.project_id,
          subjectType: 'claim',
          subjectId: claim.claimId,
          actorUserId: input.userId,
          actorSessionId: input.sessionId,
          isAgent: input.sessionId !== null,
          payload: { overlap: toDetail(overlap) },
        });
      }

      return {
        claimId: claim.claimId,
        leaseExpiresAt: claim.leaseExpiresAt,
        warnings: overlaps.filter((o) => o.severity !== 'block'),
        replayed: false,
        reclaimed: reclaim,
        status: reclaim ? status : 'claimed',
      };
    });
  }

  /**
   * **이 클레임은 부른 쪽의 것인가**(EP-TASK-07·08).
   *
   * 예전에는 `claim_id` 하나면 충분했다 — 프로젝트도, 세션도, 사용자도 보지 않았다.
   * 클레임 UUID 는 이벤트 피드·화면·로그에 그대로 실리는 값이라 비밀이 아니고, 그래서
   * 같은 프로젝트의 다른 멤버가 남의 리스를 연장하고(그리고 그 세션 앞으로 온 steer·stop 을
   * **소비하고**) 남의 클레임을 해제해 Task 를 ready 로 되돌릴 수 있었다.
   *
   * 보유자는 **그 클레임을 쥔 세션**이고, 세션이 없는 경로(사람의 REST)에서는 그 클레임을
   * 만든 사용자다. admin 은 해제만 할 수 있다 — 전표가 그렇게 적었다.
   */
  private async assertClaimOwner(
    claimId: string,
    actor: ClaimActor,
    action: 'heartbeat' | 'release',
  ): Promise<{
    agentSessionId: string | null;
    scopeSpecIds: string[];
    scopeFileGlobs: string[];
  }> {
    const { rows } = await this.db.execute<{
      project_id: string;
      user_id: string;
      agent_session_id: string | null;
      scope_spec_ids: string[] | null;
      scope_file_globs: string[] | null;
    }>(sql`SELECT project_id, user_id, agent_session_id, scope_spec_ids, scope_file_globs
             FROM claim WHERE id = ${claimId}`);
    const claim = rows[0];
    if (claim === undefined || claim.project_id !== actor.projectId) {
      // 남의 프로젝트 클레임은 **없는 것**이다 — 존재를 알려 주지 않는다
      throw new NervError(NERV_ERROR.PRECONDITION, msg('error.claim.not_active'), {
        kind: 'not_active',
        claim_id: claimId,
      });
    }

    const bySession = actor.sessionId !== null && claim.agent_session_id === actor.sessionId;
    const byUser = claim.user_id === actor.userId;
    const byAdmin = action === 'release' && actor.isAdmin;
    if (!bySession && !byUser && !byAdmin) {
      throw new NervError(NERV_ERROR.FORBIDDEN, msg('error.claim.not_owner'), {
        kind: 'not_owner',
        claim_id: claimId,
      });
    }
    return {
      agentSessionId: claim.agent_session_id,
      scopeSpecIds: claim.scope_spec_ids ?? [],
      scopeFileGlobs: claim.scope_file_globs ?? [],
    };
  }

  /**
   * 전표가 적은 이름으로 옮긴다 — `HeartbeatResult`(EP-TASK-07 · api.md §2.4).
   *
   * **두 표면이 같은 번역기를 쓴다**(D-05). 이 저장소는 번역을 한 표면에만 두었다가 이미
   * 한 번 손해를 봤다: 리뷰 제출의 `body`→`body_md` 가 MCP 쪽에만 있어 REST 로 올린
   * 지적의 본문이 전부 NULL 이었다(REQ-API-114). 게다가 REST 는 서비스 객체를 그대로
   * 돌려주고 있어서 **전표가 `lease_expires_at` 이라 적은 키를 `leaseExpiresAt` 으로**
   * 내보내고 있었다 — 소비자가 MCP 뿐이라 드러나지 않았을 뿐이다.
   */
  static toHeartbeatResult(beat: {
    leaseExpiresAt: Date;
    pending: unknown[];
    scopeOverlaps: number;
    awaiting?: ClaimAwaiting | null;
  }): {
    lease_expires_at: string;
    pending: unknown[];
    scope_overlaps: number;
    awaiting: { kind: string; refs: string[]; until: string } | null;
  } {
    return {
      lease_expires_at: beat.leaseExpiresAt.toISOString(),
      // 서버 → 세션 방향의 유일한 보장된 채널이다(agent-integration §2.4)
      pending: beat.pending,
      // 지금 내 범위와 겹치는 활성 클레임 수(block·warn만) — statusline 이 읽는다
      scope_overlaps: beat.scopeOverlaps,
      // 기록된 대기 표시 — `until` 까지 Stop 훅이 이 클레임으로 막지 않는다(REQ-API-275). 없으면 null
      awaiting:
        beat.awaiting == null
          ? null
          : {
              kind: beat.awaiting.kind,
              refs: beat.awaiting.refs,
              until: beat.awaiting.until.toISOString(),
            },
    };
  }

  /**
   * 하트비트 — 리스 연장 + **서버 → 세션 방향의 유일한 보장된 채널**이다(agent-integration §2.4).
   * 질문 답변·steer/stop 지시가 여기 실린다. Claude 의 channel capability 는 향상이고
   * 하트비트가 정본이다(Codex 에는 채널이 없다).
   */
  async heartbeat(input: {
    claimId: string;
    /** 전표의 "클레임 보유자"(EP-TASK-07) — 부른 주체다 */
    actor: ClaimActor;
    leaseSeconds?: number;
    /** 한 줄 진행 요약 — 이력이 아니라 **지금 무엇을 하는 중인가**라 덮어쓴다(LWW) */
    progress?: string | null;
    /** 세션 카드의 +N −M — 카탈로그가 처음부터 적고 있던 셋(REQ-API-081) */
    stats?: { added?: number; removed?: number; files?: number } | null;
    /** 무엇을 기다리는가(REQ-API-275) — 없으면 지운다 */
    awaiting?: ClaimAwaitingInput | null;
  }): Promise<{
    leaseExpiresAt: Date;
    pending: unknown[];
    scopeOverlaps: number;
    awaiting: ClaimAwaiting | null;
  }> {
    const owned = await this.assertClaimOwner(input.claimId, input.actor, 'heartbeat');

    // **리스 상한은 하트비트에서도 본다**(2026-10-09). 클레임만 보고 있어 MCP 하트비트는 1800초를 넘는 값도, 0 이나
    // 음수도 받았다(도구 게이트웨이는 `maximum` 을 보지 않는다). 대기 표시가 생긴 뒤로는 더 위험하다 — 리스를 늘려
    // 길게 기다리겠다고 선언한 세션은 하트비트가 30분 끊기면 무응답으로 회수되고, 작업은 그대로 `ready` 로 돌아간다
    if (input.leaseSeconds !== undefined) {
      const ttl = input.leaseSeconds;
      if (!Number.isInteger(ttl) || ttl < 1 || ttl > LEASE_TTL_SECONDS) {
        throw new NervError(
          NERV_ERROR.PRECONDITION,
          ttl > LEASE_TTL_SECONDS
            ? msg('error.claim.lease_too_long', { max: LEASE_TTL_SECONDS })
            : msg('error.mcp.invalid_input'),
          { kind: 'invalid_input', field: 'lease_seconds', min: 1, max: LEASE_TTL_SECONDS },
        );
      }
    }

    // 대기 표시는 리스와 **한 트랜잭션**이다 — 시각의 상한이 새 리스 만료 시각이고, 표시가 거절되면 연장도 없던 일이 된다
    const { leaseExpiresAt, awaiting } = await this.db.transaction(async (tx) => {
      const lease = await this.claims.renewLease(tx, input.claimId, input.leaseSeconds);
      return {
        leaseExpiresAt: lease,
        awaiting: await this.writeAwaiting(tx, input.claimId, input.awaiting ?? null, lease),
      };
    });

    /**
     * **겹침 수는 하트비트가 답한다**(2026-09-06 · 사람 결정 · REQ-API-116).
     *
     * 클레임 응답에도 겹침이 오지만 그것은 **잡던 순간의 사실**이다 — 겹침은 시간이
     * 지나며 생긴다(다른 세션이 나중에 같은 범위를 잡는다). 클레임 시점 값을 캐시에
     * 박아 두면 상태줄이 옛날 사실을 계속 보이게 되고, 그것은 0 보다 나쁘다.
     *
     * 스킬·문서·statusline 셋이 이 값을 쓰라고 적어 두고 **응답에 없어서** 상태줄의
     * 그 칸이 영원히 0 이었다(규약 6 이 이름 붙인 "유령 응답 필드"). 판정은 클레임과
     * **같은 함수**를 쓴다 — 겹침을 두 곳에서 세면 두 수가 갈라진다(D-05).
     *
     * `info` 는 세지 않는다. 한 줄짜리 상태줄에서 "그 밖의 스침"까지 세면 숫자가 늘
     * 켜져 있어 아무것도 알리지 못한다 — 세는 것은 막힘(block)과 경고(warn)다.
     */
    const overlaps = await this.db.transaction(async (tx) =>
      this.claims.detectOverlaps(tx, {
        projectId: input.actor.projectId,
        sessionId: owned.agentSessionId,
        scope: { specIds: owned.scopeSpecIds, fileGlobs: owned.scopeFileGlobs },
      }),
    );
    const scopeOverlaps = overlaps.filter((o) => o.severity !== 'info').length;

    if (input.progress != null && input.progress !== '') {
      await this.db.execute(
        sql`UPDATE claim SET progress_note = ${input.progress} WHERE id = ${input.claimId}`,
      );
    }

    // 역채널 — 답변된 질문을 여기 싣는다. Claude 의 channel capability 는 향상이고
    // 하트비트가 정본이다(Codex 에는 채널이 없다). 여기 실리지 않으면 에이전트는 모른다.
    const sessionId = owned.agentSessionId;
    if (sessionId === null) return { leaseExpiresAt, pending: [], scopeOverlaps, awaiting };

    // **세션 카드의 +N −M 이 여기서 채워진다.** 열은 처음부터 있었고 읽는 화면도 있었는데
    // 쓰는 곳이 없어 실사용 세션 34개 전부 `+0 −0` 이었다(실측 2026-09-03). 하트비트는
    // 자연 멱등(LWW)이라 마지막 값이 곧 현재 값이다 — 누적이 아니라 덮어쓰기다.
    const stats = input.stats ?? null;
    if (stats !== null) {
      await this.db.execute(sql`
        UPDATE agent_session
           SET diff_added = coalesce(${num(stats.added)}::int, diff_added),
               diff_removed = coalesce(${num(stats.removed)}::int, diff_removed),
               diff_files = coalesce(${num(stats.files)}::int, diff_files)
         WHERE id = ${sessionId}
      `);
    }

    // **사람이 보낸 지시도 여기 실린다**(2026-09-01 · REQ-API-072).
    //
    // `steer`/`stop` 은 `activity` 에 `delivered: false` 로 잘 적히고 있었는데, 그것을
    // 걷어 오는 `takePendingInstructions` 를 **아무도 부르지 않았다** — 화면은 "다음
    // 하트비트에 전달됩니다" 라고 약속하는데 그 하트비트가 지시를 싣지 않았다.
    // 보낸 사람은 보냈다고 믿고, 에이전트는 영영 듣지 못한다.
    /**
     * **기준 버전이 밀려났다는 신호도 여기로 온다**(2026-09-06 · REQ-API-119).
     *
     * `skills/impl` 은 하트비트 `pending` 에서 `basis_superseded` 를 기다리라고 오래
     * 적어 왔는데 **그 종류가 실제로는 없었다** — 값은 `nerv_spec_get` 응답 필드이자 Task
     * 후보 열일 뿐이었고, 구현 중인 에이전트에게 닿는 길이 없었다. 그래서 "스펙이 구현보다
     * 앞서갈 때 옛 기준으로 계속 구현하는 것을 막는 장치" 가 **오지 않는 신호를 기다리고**
     * 있었다(규약 6 의 유령 응답 필드, 세 번째).
     *
     * 원천은 이미 있다 — `rebrief_required_at` 을 세우는 코드가 `spec.service` 에 있고
     * `task.rebrief_required` 이벤트도 난다. 하트비트는 **그 사실을 클레임한 세션에게**
     * 실어 나른다: 이벤트는 화면이 받고, 에이전트가 보장받는 채널은 이것뿐이다.
     */
    const [answers, instructions, basis, decisions] = await Promise.all([
      this.questions.pendingFor(sessionId),
      this.sessions.takePendingInstructions(sessionId),
      this.supersededBasisFor(input.claimId),
      this.approvals.pendingDecisionsFor(sessionId),
    ]);
    // 지시가 앞이다 — stop 은 지금 하던 것을 멈추라는 말이라 답변보다 먼저 읽혀야 한다.
    // 기준 드리프트는 그다음이다: 멈추라는 말보다 급하지 않지만 답변보다는 앞선다 —
    // 답을 받아 재개하는 순간 그 답이 옛 기준 위에 얹히면 안 되기 때문이다.
    // **결재 결정은 답변 앞이다**(2026-09-07 · REQ-API-133): 승인이 났으면 재개는 그 위에서
    // 시작해야 하고, 거절이면 답변을 읽어 이어 갈 일 자체가 없어진다.
    return {
      leaseExpiresAt,
      pending: [...instructions, ...basis, ...decisions, ...answers],
      scopeOverlaps,
      awaiting,
    };
  }

  /**
   * **대기 표시를 쓰거나 지운다**(2026-10-09 · REQ-API-275 · clemvion CLE-T-ZTTHXD).
   *
   * 백그라운드 리뷰(10~17분)나 사람의 답을 기다리느라 턴을 끝내는 세션에 Stop 훅이 클레임 해제를 요구했고, 모델은
   * 기다리는 중에도 클레임을 풀었다 — 풀면 작업이 `ready` 로 돌아가 다른 세션의 `nerv_task_next` 가 가져간다.
   * 기다린다고 선언한 클레임은 `until` 까지 Stop 이 세지 않는다. 시각의 상한은 리스 만료 시각(최대 30분)이다:
   * 리스보다 오래 기다린다는 선언은 리스가 먼저 끝나 거짓이 되므로 받지 않는다. 그보다 길게 기다릴 수 있으면
   * 리뷰 단계는 `in_review` 로 옮긴다 — 리스가 끝나도 `in_review` 는 `ready` 로 돌아가지 않는다.
   * **`awaiting` 없는 하트비트는 지운다** — 기다림이 끝나고 다시 일을 시작한 세션은 하트비트부터 보낸다.
   * **작업 상태도 함께 남긴다** — 상태가 바뀌면 그 대기는 효력을 잃는다(읽는 쪽이 견준다). 전이가 이 행을 지우러
   * 오지 않게 하려는 것이다: 전이는 작업을 먼저 잠그고 해제 · 회수는 클레임을 먼저 잠근다.
   */
  private async writeAwaiting(
    tx: Tx,
    claimId: string,
    input: ClaimAwaitingInput | null,
    leaseExpiresAt: Date,
  ): Promise<ClaimAwaiting | null> {
    if (input === null) {
      await tx.execute(sql`
        UPDATE claim
           SET awaiting_kind = NULL, awaiting_refs = '{}', awaiting_until = NULL,
               awaiting_task_status = NULL
         WHERE id = ${claimId} AND awaiting_kind IS NOT NULL
      `);
      return null;
    }
    // 모르는 칸은 거절한다 — MCP 게이트웨이는 객체 안의 칸을 보지 않아 `ref`(오타)가 조용히 버려진다
    const unknown = Object.keys(input).filter((k) => !['kind', 'refs', 'until'].includes(k));
    if (unknown.length > 0) {
      throw new NervError(NERV_ERROR.PRECONDITION, msg('error.mcp.invalid_input'), {
        kind: 'invalid_input',
        field: 'awaiting',
        unknown,
        allowed: ['kind', 'refs', 'until'],
      });
    }
    const kind = assertVocab([String(input.kind)], CLAIM_AWAITING_KINDS, 'awaiting.kind')[0] ?? '';
    // MCP 는 zod 를 거치지 않는다 — 모양도 여기서 다시 본다
    const refs = input.refs ?? [];
    if (
      !Array.isArray(refs) ||
      refs.length > AWAITING_REFS_MAX ||
      refs.some((r) => typeof r !== 'string' || r === '' || r.length > AWAITING_REF_MAX)
    ) {
      throw new NervError(NERV_ERROR.PRECONDITION, msg('error.mcp.invalid_input'), {
        kind: 'invalid_input',
        field: 'awaiting.refs',
        max_items: AWAITING_REFS_MAX,
        max_length: AWAITING_REF_MAX,
      });
    }
    let until = leaseExpiresAt;
    if (input.until != null && input.until !== '') {
      const at = Date.parse(String(input.until));
      // 지금보다 뒤 · 리스 만료 시각 이하 — 지난 시각은 대기가 아니고, 리스 뒤의 시각은 리스가 먼저 끝난다
      if (Number.isNaN(at) || at <= Date.now() || at > leaseExpiresAt.getTime()) {
        // 늦을 수 있는 가장 늦은 시각을 준다 — `lease_expires_at` 이라 부르면 리스가 늘었다고 읽힌다(거절되어 늘지 않았다)
        throw new NervError(NERV_ERROR.PRECONDITION, msg('error.claim.awaiting_until'), {
          kind: 'invalid_input',
          field: 'awaiting.until',
          max_until: leaseExpiresAt.toISOString(),
        });
      }
      until = new Date(at);
    }
    await tx.execute(sql`
      UPDATE claim c
         SET awaiting_kind = ${kind}::claim_awaiting_kind,
             awaiting_refs = ${sqlArray(refs, 'text')},
             awaiting_until = ${until.toISOString()}::timestamptz,
             awaiting_task_status = t.status
        FROM task t
       WHERE c.id = ${claimId} AND t.id = c.task_id
    `);
    return { kind, refs: [...refs], until };
  }

  /**
   * 이 클레임의 기준 SpecVersion 이 밀려났는가 — 밀려났으면 하트비트 `pending` 한 줄.
   *
   * **매번 같은 것을 다시 싣는다.** 질문 답변은 한 번 전달되면 끝이지만(`delivered`),
   * 기준 드리프트는 **상태**다 — 사람이 재브리핑할 때까지 사실로 남고, 그동안 세션이
   * 재시작해도 알아야 한다. 지우는 것은 사람의 재브리핑이지 전달이 아니다.
   */
  private async supersededBasisFor(claimId: string): Promise<Record<string, unknown>[]> {
    const { rows } = await this.db.execute<Record<string, unknown>>(sql`
      SELECT 'basis_superseded' AS kind, t.id AS task_id, t.key AS task_key,
             s.key AS spec_key, sv.version_no AS basis_version_no,
             (SELECT max(v.version_no) FROM spec_version v
               WHERE v.spec_id = s.id AND v.status = 'approved') AS latest_version_no,
             t.rebrief_required_at::text AS rebrief_required_at,
             -- **그 작업의 요구사항이 새 승인본에서 빠졌다**(2026-10-16 · spec-workflow §3.3 REMOVED · REQ-API-331) — 진행 중이면
             -- 중단 확인 요청이다. 세션은 이어 가지 않고 멈춰 사람에게 묻는다(skills/impl). 요구사항이 없는 작업은 거짓이다
             r.ref AS requirement_ref,
             (r.removed_in_version_id IS NOT NULL) AS requirement_removed
        FROM claim c
        JOIN task t ON t.id = c.task_id
        JOIN spec_version sv ON sv.id = t.source_spec_version_id
        JOIN spec s ON s.id = sv.spec_id
   LEFT JOIN requirement r ON r.id = t.source_requirement_id
       WHERE c.id = ${claimId} AND c.status = 'active'
         -- 기준선으로 개발하는 작업은 세트가 약속이라 기준 드리프트가 아니다(M9 · REQ-API-210)
         AND t.baseline_id IS NULL
         AND (sv.status = 'superseded' OR t.rebrief_required_at IS NOT NULL)
    `);
    return rows;
  }

  /**
   * **이 Task 를 옮길 수 있는 사람인가**(EP-TASK-09 · 2026-09-07 개정 · REQ-API-129·130).
   *
   * 예전에는 아무 검사가 없었다 — 활성 클레임을 다른 세션이 쥐고 있어도, 내 리스가 이미
   * 만료돼 그 사이 다른 세션이 같은 Task 를 잡았어도, `done` 으로 옮길 수 있었다.
   * 그러면 "활성 소유자는 한 명" 이라는 클레임 모델의 전제가 상태 축에서 무너진다.
   *
   * **그 뒤로도 구멍이 하나 남아 있었다**: 활성 클레임이 *아예 없으면* 이 함수는 그대로
   * 돌아갔다(`if (claim === undefined) return`). 리스가 없다는 것이 거부가 아니라 무검사였던
   * 것이다 — 문서 셋이 "유효한 리스 없는 `done` 은 거부" 를 약속하는 동안(agent-integration
   * §2.7 · 백로그 E09-S05 수용 기준 · REQ-API-005) 서버는 클레임을 한 번도 쥐지 않은 세션의
   * `done` 을 받았다. 두 경로를 나눠 판정한다.
   *
   * - **세션(에이전트) 경로** — `in_progress`·`in_review`·`done`(`TASK_LEASE_BOUND_TARGETS`)
   *   으로 가려면 **그 세션이 쥔 살아 있는 클레임**이 있어야 한다. 없으면 `no_active_claim`,
   *   만료면 `lease_expired`, 둘 다 `details.reclaimable` 을 함께 준다 — 다시 잡고 이어 갈 수
   *   있는지를 모델이 그 값 하나로 판단한다(REQ-API-005).
   * - **사람 경로** — `done` 은 활성 클레임 보유자·담당자·planner·admin 만(사람 결정
   *   2026-09-07). 사람에게 리스를 요구하지 않는 이유는 사람이 리스를 쥐는 문이 없기
   *   때문이고, 아무에게나 열어 두지 않는 이유는 `done` 이 증적·스펙 영향을 채우고 닫는
   *   상태이기 때문이다.
   *
   * 나머지 목표(`backlog`·`ready`·`blocked`)에는 기존 판정만 선다 — 남의 클레임이 걸린 Task
   * 는 담당자·planner·admin 만 옮긴다.
   */
  private async assertMayTransition(
    task: { id: string; status: string; assignee_user_id: string | null },
    claim: ActiveClaimGuard | undefined,
    input: { userId: string; sessionId?: string | null; roles?: readonly string[] },
    target: string,
  ): Promise<void> {
    // planner·admin 은 남의 작업도 정리할 수 있다(전표의 "담당자·planner·admin")
    const privileged = (input.roles ?? []).some((r) => r === 'planner' || r === 'admin');
    const leaseBound = (TASK_LEASE_BOUND_TARGETS as readonly string[]).includes(target);
    // **되찾을 수 있는가**(REQ-API-005 의 `reclaimable` 실물). 살아 있는 클레임이 없고, 다시 잡으면 잡히는
    // 상태여야 참이다 — `ready` 이거나 되찾을 수 있는 상태(`TASK_RECLAIMABLE_STATUSES` · REQ-API-228)다.
    // **`claim()` 과 같은 규칙을 본다**(2026-09-28). 예전 식(`ready` 이거나 만료된 리스가 걸려 있으면 참)은
    // 회수가 `in_review` 를 되돌리지 않는다는 것을 몰라서, `in_review` 에서 리스가 만료된 세션에 참이라고
    // 답하고 클레임은 `not_ready` 로 거절했다. 모델은 이 한 값으로 "이어 갈까 접을까" 를 정한다.
    const live = claim !== undefined && !claim.expired;
    const reclaimable =
      !live &&
      (task.status === 'ready' ||
        (TASK_RECLAIMABLE_STATUSES as readonly string[]).includes(task.status));

    if (input.sessionId != null && leaseBound) {
      const mineAndLive =
        claim !== undefined && claim.agent_session_id === input.sessionId && !claim.expired;
      if (!mineAndLive) {
        const expiredMine = claim !== undefined && claim.agent_session_id === input.sessionId;
        throw new NervError(
          NERV_ERROR.LEASE_EXPIRED,
          expiredMine ? msg('error.claim.lease_expired') : msg('error.task.claim_required'),
          {
            kind: expiredMine ? 'lease_expired' : 'no_active_claim',
            task_id: task.id,
            reclaimable,
          },
        );
      }
      return;
    }

    if (input.sessionId == null && target === 'done') {
      const allowed =
        privileged ||
        task.assignee_user_id === input.userId ||
        (claim !== undefined && claim.user_id === input.userId);
      if (!allowed) {
        throw new NervError(NERV_ERROR.FORBIDDEN, msg('error.task.not_assignee'), {
          kind: 'not_assignee',
          task_id: task.id,
        });
      }
      return;
    }

    if (claim === undefined) return;

    const mine =
      (input.sessionId != null && claim.agent_session_id === input.sessionId) ||
      claim.user_id === input.userId;

    if (!mine && !privileged) {
      throw new NervError(NERV_ERROR.FORBIDDEN, msg('error.task.not_assignee'), {
        kind: 'not_assignee',
        task_id: task.id,
      });
    }
    // 만료된 리스로는 옮기지 못한다 — 그 사이 다른 세션이 이 Task 를 잡았을 수 있다
    if (mine && !privileged && claim.expired) {
      throw new NervError(NERV_ERROR.LEASE_EXPIRED, msg('error.claim.lease_expired'), {
        kind: 'lease_expired',
        task_id: task.id,
        reclaimable,
      });
    }
  }

  /**
   * 아직 끝나지 않은 선행 작업의 키 — 승격(`update()`)과 전이(`transition()`)가 같은 질의를 쓴다.
   * 둘이 따로 적으면 한쪽만 조건이 바뀌고, 그때 Task 는 문에 따라 다른 답을 받는다.
   */
  /**
   * 보관한 작업이면 409 `task_archived` — 대신할 작업이 있으면 그 키를 준다(REQ-API-286). 보관한 작업에는 클레임 ·
   * 전이 · 수정 · 증적이 붙지 않는다. 다시 일하려면 사람이 복원한다
   */
  private async assertNotArchived(tx: Tx, taskId: string): Promise<void> {
    const { rows } = await tx.execute<{
      key: string;
      archived_at: unknown;
      archive_reason: string | null;
      superseded_by: string | null;
    }>(sql`
      SELECT t.key, t.archived_at, t.archive_reason::text AS archive_reason, sup.key AS superseded_by
        FROM task t LEFT JOIN task sup ON sup.id = t.superseded_by_task_id
       WHERE t.id = ${taskId}
    `);
    const row = rows[0];
    if (row === undefined || row.archived_at == null) return;
    throw new NervError(NERV_ERROR.PRECONDITION, msg('error.task.archived'), {
      kind: 'task_archived',
      task: row.key,
      archive_reason: row.archive_reason,
      ...(row.superseded_by === null
        ? {}
        : { superseded_by: row.superseded_by, next_actions: ['nerv_task_get', 'nerv_task_claim'] }),
    });
  }

  private async pendingDependencies(tx: Tx, taskId: string): Promise<string[]> {
    const { rows } = await tx.execute<{ key: string }>(sql`
      SELECT dt.key FROM task_dependency d JOIN task dt ON dt.id = d.depends_on_task_id
       -- 보관한 작업은 아무도 기다리지 않는다(REQ-API-286)
       WHERE d.task_id = ${taskId} AND dt.status <> 'done' AND dt.archived_at IS NULL
    `);
    return rows.map((r) => r.key);
  }

  /** 전이 판정이 보는 활성 클레임 한 행 — 한 번 읽어 세 판정이 나눠 쓴다. */
  private async activeClaimOf(tx: Tx, taskId: string): Promise<ActiveClaimGuard | undefined> {
    const { rows } = await tx.execute<ActiveClaimGuard>(sql`
      SELECT id, agent_session_id, user_id, lease_expires_at <= now() AS expired
        FROM claim WHERE task_id = ${taskId} AND status = 'active' LIMIT 1
    `);
    return rows[0];
  }

  /** 클레임 해제 — reason 에 따라 Task 를 ready 로 회수하거나 그대로 둔다. */
  async release(input: {
    claimId: string;
    /**
     * **부른 쪽이 고른 이유** — 어휘는 `CLAIM_RELEASE_INPUTS` 셋이다.
     *
     * 판정이 여기 있는 이유는 표면이 둘이기 때문이다(D-05). REST 는 예전에
     * `셋 중 하나가 아니면 handoff` 라는 삼항식으로 **조용히 바꾸고** 있었고,
     * MCP 는 스키마의 `enum` 으로 거절했다 — 같은 값에 두 표면이 다르게 답했다.
     */
    reason: string;
    userId: string;
    /**
     * 인수인계 노트(REQ-API-081). 카탈로그는 처음부터 이 입력과 "인수인계 노트" 출력을
     * 적고 있었지만 저장할 열이 없어 **성공 응답과 함께 버려졌다** — 에이전트는 노트를
     * 남겼다고 믿고 다음 사람은 빈 Task 를 집었다(실측 2026-09-03).
     */
    stateNote?: string | null;
    /** 전표의 "클레임 보유자 또는 admin"(EP-TASK-08) */
    actor: ClaimActor;
  }): Promise<{ taskStatus: string; state_note: string | null }> {
    await this.assertClaimOwner(input.claimId, input.actor, 'release');
    // 어휘의 정본은 `@nerv/schema` 다 — 목록을 여기 다시 적지 않는다
    const reason = assertVocab([input.reason], CLAIM_RELEASE_INPUTS, 'reason')[0];
    return this.events.transact(async (tx, emit) => {
      // **`done` 으로 놓는 것은 끝낸 뒤다**(2026-09-28 · 사람 결정 · REQ-API-230). `done` 은 작업 상태를 건드리지
      // 않는 이유라서, 완료로 옮기기 전에 부르면 클레임만 닫히고 작업은 클레임 없는 `claimed`·`in_progress` 로
      // 남았다(다른 프로젝트에서 실제로 겪었다). 거절하면 클레임이 그대로 남아 이어서 완료로 갈 수 있다 —
      // 끝내지 못했으면 `handoff` 로 놓는다
      if (reason === 'done') {
        const { rows: state } = await tx.execute<{ status: string }>(sql`
          SELECT t.status::text AS status
            FROM claim c JOIN task t ON t.id = c.task_id
           WHERE c.id = ${input.claimId} AND c.status = 'active'
        `);
        const status = state[0]?.status;
        if (status !== undefined && status !== 'done') {
          throw new NervError(
            NERV_ERROR.PRECONDITION,
            msg('error.claim.release_not_done', { status }),
            { kind: 'not_done', status, claim_id: input.claimId },
          );
        }
      }
      const { rows } = await tx.execute<{
        task_id: string;
        project_id: string;
        agent_session_id: string | null;
        release_note: string | null;
      }>(sql`
        UPDATE claim
           SET status = 'released', released_at = now(),
               -- **고른 이유가 그대로 남는다**(2026-09-05 · REQ-API-107). 예전에는
               -- done 외를 전부 manual 로 뭉쳐 **인계와 포기가 같은 값**이 됐다 — 다음
               -- 사람이 "왜 내려놨나" 를 물으면 답할 수 있는 것은 노트뿐이었고, 노트를
               -- 안 남기면 그것도 없었다. 서버가 판정하는 expired·conflict 와 축이
               -- 다르므로, 부른 쪽이 고른 값은 고른 대로 들어간다.
               release_reason = ${reason}::claim_release_reason,
               -- 빈 노트로 앞의 노트를 지우지 않는다 — 인계는 덧쓰기가 아니라 남기는 일이다
               release_note = coalesce(${input.stateNote ?? null}::text, release_note)
         WHERE id = ${input.claimId} AND status = 'active'
        RETURNING task_id, project_id, agent_session_id, release_note
      `);
      const claim = rows[0];
      if (claim === undefined) {
        throw new NervError(NERV_ERROR.PRECONDITION, msg('error.claim.not_active'), {
          kind: 'not_active',
          claim_id: input.claimId,
        });
      }

      // done 이 아니면 Task 를 ready 로 되돌린다 — 산출물·Activity 는 보존한다(§4.5)
      let taskStatus = 'unchanged';
      if (reason !== 'done') {
        const { rows: t } = await tx.execute<{
          status: string;
          source_requirement_id: string | null;
        }>(
          sql`
            UPDATE task SET status = 'ready', delegate_session_id = NULL
             WHERE id = ${claim.task_id} AND status IN ('claimed', 'in_progress')
            RETURNING status::text AS status, source_requirement_id
          `,
        );
        taskStatus = t[0]?.status ?? 'unchanged';
        // **회수도 구현 축을 움직인다**(2026-09-07 · REQ-API-141). 놓아 준 Task 가 ready 로
        // 돌아가면 그 요구사항은 더 이상 `in_progress` 가 아닐 수 있다 — 재파생하지 않으면
        // 아무도 하지 않는 일이 대시보드에서 계속 진행 중이다.
        if (t[0] !== undefined) await this.refreshImplStatus(tx, t[0].source_requirement_id);
      }

      await emit({
        type: NERV_EVENT.CLAIM_RELEASED,
        projectId: claim.project_id,
        subjectType: 'claim',
        subjectId: input.claimId,
        actorUserId: input.userId,
        actorSessionId: claim.agent_session_id,
        isAgent: claim.agent_session_id !== null,
        payload: { reason },
      });

      return { taskStatus, state_note: claim.release_note };
    });
  }

  /**
   * nerv_task_update · EP-TASK-09 — **done 게이트 판정의 단일 지점**이다.
   *
   * 판정하는 것은 조건 4·5(증적·스펙 영향 선언)이고, **리뷰 커버리지 조건(1~3)은 정책이
   * 켠다**(2026-09-07 · REQ-API-146~148). 이 주석은 오래 "FR-09 가 Phase 2 라 판정할 데이터가
   * 없다" 고 적고 있었는데, 리뷰 수집은 들어왔고([4.1](../../../../../docs/04-mvp/scope.md)
   * §3.2 FR-09) 이월된 것은 커버리지의 **게이트 조건**뿐이었다. 조건 6(테스트 증적)은
   * 여전히 이월이다(4.8 E09-S05).
   *
   * 조건 5(스펙 영향 선언)가 clemvion 에서 가장 잘 작동한 규칙의 이식이다: "작업 완료가 스펙
   * 정합 결정을 강제 동반"하게 만들면 완료 시점에 아무도 스펙을 보지 않는 사태가 구조적으로
   * 불가능해진다. `none` sentinel 을 허용하되 **선언 자체는 필수**라는 점이 핵심이다.
   */
  /**
   * 구현 축을 다시 파생한다(D-03 · spec-workflow §1.3). 규칙은 `impl-status.ts` 한 곳이다.
   *
   * 요구사항에 매이지 않은 Task 도 많으므로 `null` 이면 할 일이 없다 — 그때 조용히 지나가는
   * 것이 맞다(요구사항 없는 작업이 잘못된 것은 아니다).
   */
  private async refreshImplStatus(tx: Tx, requirementId: string | null): Promise<void> {
    if (requirementId === null) return;
    await recomputeImplStatus(tx, requirementId);
  }

  async transition(input: {
    projectId: string;
    taskId: string;
    status: string;
    userId: string;
    sessionId?: string | null;
    /** 전표의 "담당자·planner·admin" 판정 축 — 표면이 실어 준다 */
    roles?: readonly string[];
    specImpact?: Record<string, unknown> | null;
    blockedReason?: string | null;
    evidence?: { kind: string; locator: string; note?: string | null | undefined }[];
  }): Promise<{ status: string; gate?: { ok: boolean; missing: string[] } }> {
    /** done 이 fail-open 을 남겼는가 — 커밋한 뒤에 격상을 본다(2026-10-15 · REQ-API-319) */
    const after = { failopen: false };
    const result = await this.events.transact(async (tx, emit) => {
      // 키로 왔든 UUID 로 왔든 같은 작업을 가리킨다(§1.4b)
      const taskId = await this.resolveTaskId(tx, input.projectId, input.taskId);
      const { rows } = await tx.execute<{
        status: string;
        project_id: string;
        key: string;
        source_requirement_id: string | null;
        assignee_user_id: string | null;
        goal_md: string | null;
        output_format_md: string | null;
        tools_sources_md: string | null;
        boundaries_md: string | null;
      }>(
        sql`SELECT status::text AS status, project_id, key, source_requirement_id,
                   assignee_user_id, goal_md, output_format_md, tools_sources_md, boundaries_md
              FROM task WHERE id = ${taskId} FOR UPDATE`,
      );
      const task = rows[0];
      if (task === undefined || task.project_id !== input.projectId) {
        throw new NervError(NERV_ERROR.PRECONDITION, msg('error.task.not_found'), {
          kind: 'not_found',
        });
      }
      // 보관한 작업은 옮기지 않는다(REQ-API-286) — 다시 일하려면 사람이 먼저 복원한다
      await this.assertNotArchived(tx, taskId);
      if (task.status === input.status) {
        // 같은 목표 상태로의 재호출은 no-op 성공이다(멱등 — agent-integration §2.3)
        return { status: task.status };
      }

      // **`claimed` 는 어휘에는 있고 이 문에는 없다**(2026-09-07 · REQ-API-132). 그 상태로
      // 가는 길은 원자적 클레임 하나뿐이라(`claim()`), 상태만 써 넣으면 **클레임 행 없이
      // `claimed` 인 Task** 가 된다 — 아무도 쥐지 않았는데 `next()` 에도 안 보이고 잡을 수도
      // 없는 Task 다. "모르는 값"(어휘 오류)과는 다른 답을 준다: 갈 길이 따로 있다는 말이다.
      if (input.status === 'claimed') {
        throw new NervError(
          NERV_ERROR.PRECONDITION,
          msg('error.task.transition_not_allowed', { from: task.status, to: input.status }),
          {
            kind: 'transition_not_allowed',
            from: task.status,
            to: input.status,
            next_actions: ['nerv_task_claim'],
          },
        );
      }
      // **어휘 안의 값만 받는다.** 예전에는 입력을 그대로 `::task_status` 로 캐스팅해
      // 오타 하나가 500(22P02)이 됐다 — 그것은 "그런 상태는 없다" 가 아니라 서버 오류다.
      // `?? input.status` 는 도달하지 않는다 — 통과한 값이 그대로 배열의 첫 항목이다
      const nextStatus =
        assertVocab([input.status], TASK_TRANSITION_TARGETS, 'status')[0] ?? input.status;

      // **끝난 일은 조용히 되살아나지 않는다.** done 은 게이트를 통과해 닫힌 상태이고
      // (증적·spec_impact) 그것을 지나 되돌리는 것은 새 결정이라 이 문으로 하지 않는다.
      if (task.status === 'done') {
        throw new NervError(NERV_ERROR.PRECONDITION, msg('error.task.done_is_final'), {
          kind: 'not_allowed',
          from: task.status,
          to: input.status,
        });
      }

      // 활성 클레임 한 행을 여기서 한 번 읽고 세 판정이 나눠 쓴다(문지기·해제 요구·ready 판정)
      const claim = await this.activeClaimOf(tx, taskId);
      await this.assertMayTransition(
        { id: taskId, status: task.status, assignee_user_id: task.assignee_user_id },
        claim,
        input,
        nextStatus,
      );

      // **되돌리려면 먼저 놓는다**(2026-09-07 · REQ-API-132). 활성 클레임이 걸린 Task 의
      // 상태만 `ready`·`backlog` 로 바꾸면 클레임 행은 그대로 살아 있다 — 그 Task 는 큐에
      // 있는 것처럼 보이지만 다음 클레임은 부분 unique(`claim_task_active_uq`)에 걸려
      // 500 이 된다. 놓는 문은 이미 둘 있다(해제 · 세션 중단).
      if (claim !== undefined && (nextStatus === 'ready' || nextStatus === 'backlog')) {
        throw new NervError(NERV_ERROR.PRECONDITION, msg('error.task.release_required'), {
          kind: 'release_required',
          task_id: taskId,
          claim_id: claim.id,
        });
      }

      for (const item of input.evidence ?? []) {
        // 어휘의 정본은 `@nerv/schema` 다 — 모르는 값은 거절이지 500 이 아니다(REQ-API-112)
        const evidence = assertVocab([item.kind], evidenceKind.enumValues, 'kind')[0];
        // **형식도 어휘다**(2026-09-07 · REQ-API-147). 커밋 자리에 "다 했습니다" 가 들어가면
        // 게이트는 통과하지만 증적은 아무것도 가리키지 않는다 — 그것이 자기 신고다.
        const shape = checkEvidenceLocator(evidence ?? item.kind, item.locator);
        if (!shape.ok) {
          throw new NervError(
            NERV_ERROR.PRECONDITION,
            msg('error.evidence.locator_shape', { kind: item.kind }),
            {
              kind: 'invalid_input',
              field: 'locator',
              evidence_kind: item.kind,
              reason: shape.reason,
            },
          );
        }
        // **설명은 locator 가 아니라 여기다**(2026-09-28 · 사람 결정 · REQ-API-229) — 설명을 둘 자리가 없어
        // 커밋 SHA 뒤에 붙인 설명이 형식 검사에 걸렸다
        const note = normalizeEvidenceNote(item.note);
        if (!note.ok) {
          throw new NervError(
            NERV_ERROR.PRECONDITION,
            msg('error.evidence.note_too_long', { max: EVIDENCE_NOTE_MAX }),
            { kind: 'invalid_input', field: 'note', reason: note.reason, max: EVIDENCE_NOTE_MAX },
          );
        }
        await tx.execute(sql`
          INSERT INTO evidence (id, project_id, task_id, kind, locator, note, source)
          VALUES (${newId()}, ${input.projectId}, ${taskId}, ${evidence}::evidence_kind,
                  ${item.locator}, ${note.value},
                  ${input.sessionId == null ? 'human' : 'agent'}::evidence_source)
        `);
      }

      if (input.status === 'done') {
        const gate = await this.assertDoneGate(tx, taskId, input.projectId, input.specImpact);
        if (!gate.ok) {
          throw new NervError(NERV_ERROR.PRECONDITION, msg('error.task.done_gate'), {
            kind: 'done_gate',
            missing: gate.missing,
            // **어느 리뷰 종류가 비었나**(2026-10-09 · REQ-API-274) — 코드를 내지 않은 작업이면 사람이 그 종류를
            // 사유와 함께 면제한다(작업 화면 · EP-APR-04 `kinds`). 리뷰를 꾸며 내지 않게 기계가 읽을 값을 준다
            ...(gate.uncoveredKinds.length > 0 ? { uncovered_kinds: gate.uncoveredKinds } : {}),
            // **어느 종류를 어느 커밋에 대해 다시 리뷰받아야 하나**(2026-10-15 · REQ-API-314) — 리뷰가 본 커밋 뒤에 새
            // 커밋이 왔다. 답은 면제가 아니라 새 커밋의 리뷰라 `uncovered_kinds` 와 나눠 준다
            ...(gate.staleReviews.length > 0 ? { stale_reviews: gate.staleReviews } : {}),
          });
        }
        await tx.execute(sql`
          UPDATE task SET status = 'done', done_at = now(),
                          spec_impact = ${JSON.stringify(input.specImpact ?? {})}::jsonb
           WHERE id = ${taskId}
        `);
        await emit({
          type: NERV_EVENT.TASK_DONE,
          projectId: input.projectId,
          subjectType: 'task',
          subjectId: taskId,
          subjectKey: task.key,
          actorUserId: input.userId,
          actorSessionId: input.sessionId ?? null,
          isAgent: input.sessionId != null,
          fromState: task.status,
          toState: 'done',
          // **done 게이트가 무엇을 봤는지 남긴다**(2026-10-15 · 사람 결정 · REQ-API-303). done 에는 사람 승인이 없으므로
          // (2026-09-28 결정 · 10-15 재확인) 이 기록이 그 판정의 감사다 — 적용 정책 지문 · 조건별 결과 · 면제를 썼는가
          payload: {
            policy_fingerprint: gate.audit.policyFingerprint,
            ...(gate.audit.policyFallback ? { policy_fallback: true } : {}),
            done_gate: {
              conditions: gate.audit.checks,
              waiver_used: gate.audit.waiverUsed,
              // 리뷰 조건이 견준 작업의 최신 커밋(REQ-API-314) — 몰랐으면 null 이고 아래 `gate.failopen` 이 함께 남는다
              ...(gate.audit.headSha === undefined ? {} : { head_sha: gate.audit.headSha }),
            },
          },
        });
        if (gate.failopen !== null) {
          // **통과 + 기록**(D-14). 신선도를 판정하지 못하고 닫았다는 사실은 감사가 알아야 한다 — done 과 같은 트랜잭션이라
          // 닫히지 않은 시도는 남기지 않는다(그때는 아무것도 넘기지 않았다)
          await emit({
            type: NERV_EVENT.GATE_FAILOPEN,
            projectId: input.projectId,
            subjectType: 'task',
            subjectId: taskId,
            subjectKey: task.key,
            actorUserId: input.userId,
            actorSessionId: input.sessionId ?? null,
            isAgent: input.sessionId != null,
            payload: {
              gate: FAILOPEN_GATE.DONE_GATE,
              error: gate.failopen.error,
              ...(gate.failopen.kinds.length > 0 ? { kinds: gate.failopen.kinds } : {}),
            },
          });
          after.failopen = true;
        }
        await this.refreshImplStatus(tx, task.source_requirement_id);
        // 응답은 그대로다 — 감사 재료는 이벤트의 것이다
        const verdict = { ok: gate.ok, missing: gate.missing, uncoveredKinds: gate.uncoveredKinds };
        return { status: 'done', gate: verdict };
      }

      // **`ready` 는 도착지가 아니라 판정이다**(2026-09-07 · REQ-API-131). 큐에 들어간다는 것은
      // 아무 세션이나 집어 갈 수 있다는 뜻이라, 위임 명세 4요소와 선행 의존이 여기서 선다 —
      // `update()` 의 승격 경로만 그것을 보고 이 문은 그대로 통과시켰다. 4요소가 빈 채로
      // 들어간 Task 는 DB CHECK 가 막긴 했지만 돌아오는 것은 제약 이름뿐이라(400), 무엇을
      // 채워야 하는지 아무도 알 수 없었다.
      if (nextStatus === 'ready') {
        this.assertDelegationSpec(task);
        const pending = await this.pendingDependencies(tx, taskId);
        if (pending.length > 0) {
          throw new NervError(
            NERV_ERROR.PRECONDITION,
            msg('error.task.dependencies_pending', { pending: pending.join(', ') }),
            { kind: 'dependencies_pending', pending },
          );
        }
        // 큐로 돌아가는 것이므로 막힘 사유와 위임 세션을 함께 지운다 — 남겨 두면 다음 사람이
        // 이미 해소된 사유를 읽는다
        await tx.execute(sql`
          UPDATE task SET status = 'ready', blocked_reason = NULL, delegate_session_id = NULL
           WHERE id = ${taskId}
        `);
        await emit({
          type: NERV_EVENT.TASK_READY,
          projectId: input.projectId,
          subjectType: 'task',
          subjectId: taskId,
          subjectKey: task.key,
          actorUserId: input.userId,
          actorSessionId: input.sessionId ?? null,
          isAgent: input.sessionId != null,
          fromState: task.status,
          toState: 'ready',
        });
        await this.refreshImplStatus(tx, task.source_requirement_id);
        return { status: 'ready' };
      }

      if (input.status === 'blocked' && (input.blockedReason ?? '').trim() === '') {
        // 사유 없는 blocked 는 백로그 부패의 씨앗이다(§1.4) — CHECK 도 막지만 사유를 알려준다
        throw new NervError(NERV_ERROR.PRECONDITION, msg('error.task.blocked_reason_required'), {
          kind: 'blocked_reason_required',
        });
      }
      // **어휘 판정은 도메인 한 곳이다**(D-05). REST 는 zod 가 먼저 보지만 MCP 는 인자를
      // 문자열로 그대로 실어 오므로(`task.tools.ts`), 여기서 보지 않으면 도구 경로로 들어온
      // 아무 문자열이 저장된다 — 그러면 화면의 blocked 필터가 그 순간부터 사실을 못 센다.
      if (input.blockedReason != null && input.blockedReason !== '') {
        assertVocab([input.blockedReason], BLOCKED_REASONS, 'blocked_reason');
      }

      await tx.execute(sql`
        UPDATE task SET status = ${nextStatus}::task_status,
                        blocked_reason = ${input.blockedReason ?? null}
         WHERE id = ${taskId}
      `);
      await emit({
        type: input.status === 'blocked' ? NERV_EVENT.TASK_BLOCKED : NERV_EVENT.TASK_UPDATED,
        projectId: input.projectId,
        subjectType: 'task',
        subjectId: taskId,
        subjectKey: task.key,
        actorUserId: input.userId,
        actorSessionId: input.sessionId ?? null,
        isAgent: input.sessionId != null,
        fromState: task.status,
        toState: input.status,
      });
      // **전이하면 구현 축도 움직인다**(REQ-API-097 · 2026-09-07 보완). done 만 재파생하고
      // 있었는데, `in_progress`·`blocked` 로 옮겨도 그 요구사항의 상태는 달라진다 — 재파생을
      // 빠뜨리면 대시보드는 옛 값을 계속 말한다.
      await this.refreshImplStatus(tx, task.source_requirement_id);
      return { status: input.status };
    });
    // **격상은 done 의 트랜잭션 밖에서 본다** — 확인이 실패해도 닫힌 done 은 그대로다(fail-open 의 뜻). 실패해도 던지지
    // 않고, 워커 잡이 다시 본다(`FailopenService`)
    if (after.failopen) await this.failopen.afterFailopen(input.projectId);
    return result;
  }

  /**
   * done 전이 조건 — 기본은 조건 4·5, 강화 둘(증적 출처·리뷰 커버리지)은 **정책이 켠다**.
   * 조건 6(테스트 증적)은 이월이다(4.8 E09-S05).
   *
   * 판정 불가는 실패가 아니라 fail-open + 관측이다(D-14). 이 게이트에서 그 경로는 하나다 — 리뷰 조건의 커밋
   * 신선도를 볼 재료(작업의 `commit` 증적 · 라운드의 커밋 SHA)가 없을 때다(2026-10-15 · REQ-API-314). 그때는 신선도만
   * 넘기고, 통과하면 `gate.failopen` 을 남긴다. 리뷰가 없거나 열린 발견이 있으면 그대로 막는다.
   */
  /**
   * **게이트는 해소된 것만 본다**(2026-09-10 · REQ-API-156). 예전 시그니처는 `transition()`
   * 의 `input` 을 통째로 받았고, 그래서 `taskId` 가 **키인 채로** 세 질의에 들어갔다 —
   * 키로 `done` 을 부르면 `evidence.task_id = 'SUD-T-…'` 가 `22P02` 로 터졌고, 그 그물이
   * (REQ-API-106) 그것을 400 으로 내려 **서버 결함이 호출자의 입력 오류로 보였다.** 두 줄
   * 아래의 `UPDATE` 는 같은 블록에서 해소된 id 를 옳게 쓰고 있었으니 빠진 것은 여기 하나였다.
   * 참조가 아니라 **id 를 받는 시그니처**로 못 박아 같은 실수가 다시 가능하지 않게 한다.
   */
  private async assertDoneGate(
    tx: Parameters<Parameters<NervDb['transaction']>[0]>[0],
    /** `resolveTaskId()` 를 지난 UUID 다 — 키를 넘기면 타입이 막지 못하니 이름으로 못 박는다 */
    taskId: string,
    projectId: string,
    specImpact: Record<string, unknown> | null | undefined,
  ): Promise<{
    ok: boolean;
    missing: string[];
    uncoveredKinds: string[];
    /** 리뷰가 본 커밋 뒤에 새 커밋이 온 종류(2026-10-15 · REQ-API-314) — 거부의 `details.stale_reviews` */
    staleReviews: StaleReview[];
    /** 커밋 신선도를 판정하지 못하고 넘긴 것 — 통과하면 `gate.failopen` 으로 남긴다(D-14) */
    failopen: DoneGateFailopen | null;
    /** `task.done` 이 남기는 감사 재료(2026-10-15 · REQ-API-303) — 응답에는 넣지 않는다 */
    audit: {
      policyFingerprint: string;
      policyFallback: boolean;
      checks: DoneGateCheck[];
      waiverUsed: boolean;
      /** 리뷰 조건이 견준 작업의 최신 커밋 — 리뷰를 보지 않았으면 `undefined`, 커밋을 몰랐으면 `null` */
      headSha: string | null | undefined;
    };
  }> {
    const missing: string[] = [];
    const uncoveredKinds: string[] = [];
    const staleReviews: StaleReview[] = [];
    let failopen: DoneGateFailopen | null = null;
    let headSha: string | null | undefined;
    // **본 조건과 결과를 함께 적는다**(2026-10-15 · 사람 결정 · REQ-API-303). done 에는 사람 승인이 없어서, 나중에
    // "그때 무엇을 보고 닫았나" 를 물으면 답할 곳이 이 기록뿐이다. 정책이 켠 조건만 적는다
    const checks: DoneGateCheck[] = [];
    let waiverUsed = false;

    // 조건 5 — 스펙 영향 선언. none sentinel 을 허용하되 선언 자체는 필수다
    const impact = specImpact;
    const impactMissing =
      impact === null || impact === undefined || Object.keys(impact).length === 0;
    if (impactMissing) missing.push(text('task.missing.spec_impact'));
    checks.push({ condition: 'spec_impact', result: impactMissing ? 'failed' : 'passed' });

    // **강화는 프로젝트가 켠다**(2026-09-07 · REQ-API-146). 기본은 오늘과 같다 —
    // 서버가 일괄로 켜면 오늘 통과하던 작업이 내일 막히고, 그 이유를 아무도 고르지 않았다.
    const { rows: policyRows } = await tx.execute<{ gate_policy: unknown }>(
      sql`SELECT gate_policy FROM project WHERE id = ${projectId}`,
    );
    const { policy: gatePolicy, valid } = effectiveGatePolicy(policyRows[0]?.gate_policy);
    if (!valid) {
      // **조용히 기본값으로 가지 않는다**(2026-09-28 · REQ-API-240) — 판정은 멈추지 않되 운영자가 알아야 한다.
      // 보존 잡(retention.job.ts)과 같은 규율이다. 예전에는 아무 기록 없이 리뷰 조건을 끈 채 통과시켰다
      this.logger.warn(
        `gate_policy 가 유효하지 않습니다 — done 게이트는 기본값을 씁니다 (project=${projectId})`,
      );
    }
    const policy = gatePolicy.done_gate;

    // 조건 4 — Requirement ↔ 구현 Evidence 1건 이상.
    // `ci_or_human` 이면 **에이전트가 스스로 올린 것은 세지 않는다** — 자기 신고 문자열
    // 하나로 닫히는 게이트는 산문 규약과 같다.
    const sourceFilter =
      policy.evidence_source === 'ci_or_human' ? sql` AND source IN ('ci', 'human')` : sql``;
    const { rows } = await tx.execute<{ n: number }>(
      sql`SELECT count(*)::int AS n FROM evidence
           WHERE task_id = ${taskId}${sourceFilter}`,
    );
    const evidenceMissing = (rows[0]?.n ?? 0) === 0;
    if (evidenceMissing) {
      missing.push(
        policy.evidence_source === 'ci_or_human'
          ? text('task.missing.evidence_source')
          : text('task.missing.evidence'),
      );
    }
    checks.push({ condition: 'evidence', result: evidenceMissing ? 'failed' : 'passed' });

    // 조건 1~3 — 리뷰 커버리지. FR-10 이 오래 이월해 온 조건이고, 이제 **정책으로 켠다**.
    // 면제(`gate_bypass` 결재)가 있으면 둘 다 넘어간다 — 면제는 기록된 예외다(FR-10).
    if (policy.review_coverage !== false) {
      // **면제는 둘이다**(2026-10-09 · REQ-API-274). 범위 없는 면제(`bypass_kinds` NULL)는 예전처럼 리뷰 커버리지를
      // 통째로 넘긴다. 범위를 고른 면제는 그 종류만 요구에서 뺀다 — 코드를 내지 않은 작업이 `code` 리뷰를 꾸며 내지 않고
      // 닫히게 하는 길이다(clemvion CLE-T-2NVZA4 · CLE-T-SJAYNM).
      const { rows: waivers } = await tx.execute<{ kinds: string[] | null }>(sql`
        SELECT bypass_kinds::text[] AS kinds FROM approval
         WHERE is_bypass AND subject_type = 'gate_bypass' AND subject_id = ${taskId}
           -- 끝낸 면제는 세지 않는다(2026-10-17 · REQ-API-357). 이미 done 이 된 작업은 그대로다 — 이 판정은 전이 때만 돈다
           AND revoked_at IS NULL
      `);
      const waivedAll = waivers.some((w) => w.kinds === null);
      const waivedKinds = new Set(waivers.flatMap((w) => w.kinds ?? []));
      // 정책이 요구하는 종류 — 종류 목록이 아니면 비어 있다(종류 무관 조건 하나)
      const requiredKinds = Array.isArray(policy.review_coverage)
        ? [...new Set(policy.review_coverage)]
        : [];
      // **코드를 낸 작업의 코드 계열 면제는 세지 않는다** — 면제 뒤에 커밋 · PR · 코드 경로 증적이 붙었으면 그 전제가
      // 깨졌다. 코드가 있는 작업의 code 리뷰 요구는 약해지지 않는다
      const codeWaived = [...waivedKinds].filter((k) =>
        (CODE_REVIEW_KINDS as readonly string[]).includes(k),
      );
      // 세지 않은 면제는 그 종류의 리뷰가 비어 있을 때만 이유로 적는다 — 진짜 리뷰를 통과했거나 정책이 그 종류를 요구하지
      // 않으면 막을 것이 없다. 면제는 지워지지 않으므로 무조건 적으면 그 작업은 영영 닫히지 않는다
      const voidKinds = new Set<string>();
      if (!waivedAll && codeWaived.length > 0) {
        const { rows: code } = await tx.execute<{ n: number }>(sql`
          SELECT count(*)::int AS n FROM evidence
           WHERE task_id = ${taskId} AND kind::text = ANY(${sqlArray(CODE_EVIDENCE_KINDS, 'text')})
        `);
        if ((code[0]?.n ?? 0) > 0) {
          for (const kind of codeWaived) {
            waivedKinds.delete(kind);
            voidKinds.add(kind);
          }
        }
      }
      if (waivedAll) {
        // 범위 없는 면제는 리뷰 조건을 통째로 넘긴다 — 정책이 요구한 조건마다 면제로 적는다
        waiverUsed = true;
        if (requiredKinds.length > 0) {
          for (const kind of requiredKinds)
            checks.push({ condition: 'review_kind', kind, result: 'waived' });
        } else {
          checks.push({ condition: 'review_coverage', result: 'waived' });
        }
      } else {
        // **리뷰는 작업의 최신 커밋을 본 것만 센다**(2026-10-15 · Phase 2 E16-S01 · REQ-API-314). 예전에는 종류마다 가장
        // 최근 라운드를 커밋과 상관없이 봐서, 리뷰를 받은 뒤 새 커밋을 올려도 done 이 통과했다 — 리뷰가 본 적 없는 코드가
        // "리뷰를 통과한 작업" 으로 닫혔다. 최신 커밋은 그 작업에 붙은 `commit` 증적 가운데 서버가 가장 나중에 받은 것이다
        // (`commit-scope.ts` — 구현 축의 `verified` 와 같은 함수다). 모르면 신선도만 넘기고 기록을 남긴다(D-14)
        // 고른 종류를 모두 면제했으면 볼 리뷰가 없다 — 그때는 커밋도 읽지 않고 감사에도 적지 않는다
        const judged =
          !Array.isArray(policy.review_coverage) ||
          requiredKinds.some((kind) => !waivedKinds.has(kind));
        const head = judged ? await latestTaskCommit(tx, taskId) : null;
        if (judged) headSha = head;
        const reviewed = Array.isArray(policy.review_coverage)
          ? await this.judgeReviewKinds(tx, {
              projectId,
              taskId,
              requiredKinds,
              waivedKinds,
              voidKinds,
              headSha: head,
              requiredRoles: gatePolicy.review_roles,
            })
          : await this.judgeAnyReview(tx, { projectId, taskId, headSha: head });
        missing.push(...reviewed.missing);
        uncoveredKinds.push(...reviewed.uncoveredKinds);
        staleReviews.push(...reviewed.stale);
        checks.push(...reviewed.checks);
        if (reviewed.waiverUsed) waiverUsed = true;
        failopen = reviewed.failopen;
      }
    }
    return {
      ok: missing.length === 0,
      missing,
      uncoveredKinds,
      staleReviews,
      failopen,
      audit: {
        // 판정에 쓴 정책의 지문이다 — 정책이 깨졌으면 대신 쓴 기본 정책의 것(REQ-API-240)
        policyFingerprint: policyFingerprint(gatePolicy),
        policyFallback: !valid,
        checks,
        waiverUsed,
        headSha,
      },
    };
  }

  /**
   * 종류 목록 조건(REQ-API-250) — 종류마다 **작업의 최신 커밋을 본 라운드**가 게이트 판정을 통과해야 한다(REQ-API-314).
   * 판정은 게이트 판정 조회(EP-REV-08)와 한 곳이다 — CI 가 본 값과 done 이 본 값이 다르면 어느 쪽도 믿지 못한다.
   *
   * 그 커밋의 라운드가 없는 종류는 둘로 나뉜다. 라운드가 아예 없으면 지금처럼 「리뷰가 없다」. 라운드가 있으면 「최신
   * 커밋을 다시 리뷰받아야 한다」(`stale_reviews` — 면제가 아니라 다시 리뷰가 답이라 `uncovered_kinds` 에 넣지 않는다).
   * 앞 라운드가 본 것이 커밋 SHA 가 아니어도(제출이 그것을 거절하기 전에 들어온 라운드) 같다 — 최신 커밋을 봤다고 말할
   * 근거가 없다(2026-10-15 · 사람 결정 · `not_a_commit`). 작업의 커밋을 모를 때만(`headSha` null) 모든 종류를 예전처럼
   * 가장 최근 라운드로 판정하고 fail-open 을 남긴다 — 그것은 제출하는 쪽이 고칠 수 없는 환경의 빈칸이다.
   */
  private async judgeReviewKinds(
    tx: Tx,
    input: {
      projectId: string;
      taskId: string;
      requiredKinds: string[];
      waivedKinds: Set<string>;
      voidKinds: Set<string>;
      headSha: string | null;
      requiredRoles: Readonly<Partial<Record<string, readonly string[]>>>;
    },
  ): Promise<ReviewJudgement> {
    const missing: string[] = [];
    const uncoveredKinds: string[] = [];
    const stale: StaleReview[] = [];
    const checks: DoneGateCheck[] = [];
    let waiverUsed = false;
    const kinds = input.requiredKinds.filter((k) => !input.waivedKinds.has(k));
    const results = new Map<string, DoneGateResult>();
    for (const kind of input.requiredKinds) {
      if (input.waivedKinds.has(kind)) results.set(kind, 'waived');
    }
    const base = {
      projectId: input.projectId,
      taskId: input.taskId,
      // 종류마다 반드시 보고해야 하는 역할(REQ-API-252) — 게이트 판정과 같은 정책 값이다
      requiredRoles: input.requiredRoles,
    };
    const verdicts = await roundVerdicts(tx, {
      ...base,
      kinds,
      headSha: input.headSha,
      headMatch: 'commit',
    });
    let failopen: DoneGateFailopen | null = null;
    // 최신 커밋의 라운드는 없는데 다른 라운드가 있는 종류 — 그 라운드가 본 것(받은 값 그대로)
    let staleHeads = new Map<string | null, string>();
    if (input.headSha === null) {
      if (kinds.length > 0) failopen = { error: 'commit_unknown', kinds };
    } else {
      const absent = verdicts.filter((v) => v.state === 'uncovered').map((v) => v.kind);
      staleHeads = await latestRoundHeads(tx, { ...base, kinds: absent });
    }
    for (const v of verdicts) {
      const before = missing.length;
      const reviewedSha = staleHeads.get(v.kind);
      if (v.state === 'uncovered' && reviewedSha !== undefined && input.headSha !== null) {
        // 커밋 SHA 가 아닌 라운드도 다시 리뷰다 — 그 라운드가 최신 커밋을 봤는지 알 수 없다(2026-10-15 · 사람 결정)
        const commit = isCommitSha(reviewedSha);
        missing.push(
          text(commit ? 'task.missing.review_kind_stale' : 'task.missing.review_kind_not_commit', {
            kind: v.kind,
            reviewed: shortSha(reviewedSha),
            head: shortSha(input.headSha),
          }),
        );
        stale.push({
          kind: v.kind,
          head_sha: input.headSha,
          reviewed_sha: reviewedSha,
          reason: commit ? STALE_REVIEW_REASON.NEWER_COMMIT : STALE_REVIEW_REASON.NOT_A_COMMIT,
        });
      } else if (v.state === 'uncovered') {
        if (input.voidKinds.has(v.kind)) {
          missing.push(text('task.missing.review_waiver_void', { kind: v.kind }));
        }
        missing.push(text('task.missing.review_kind_uncovered', { kind: v.kind }));
        uncoveredKinds.push(v.kind);
      } else if (v.reasons.includes('running') || v.reasons.includes('failed')) {
        missing.push(text('task.missing.review_kind_unfinished', { kind: v.kind }));
      } else if (v.reasons.includes('open_critical') || v.reasons.includes('open_warning')) {
        missing.push(
          text('task.missing.review_kind_open', {
            kind: v.kind,
            critical: v.open.critical,
            warning: v.open.warning,
          }),
        );
      }
      if (v.roles.missing.length > 0 && v.state !== 'uncovered') {
        missing.push(
          text('task.missing.review_kind_roles', {
            kind: v.kind,
            roles: v.roles.missing.join(' · '),
          }),
        );
      }
      results.set(v.kind, missing.length > before ? 'failed' : 'passed');
    }
    // 정책에 적힌 순서대로 — 면제한 종류도 그 자리에 둔다
    for (const kind of input.requiredKinds) {
      const result = results.get(kind);
      if (result === undefined) continue;
      if (result === 'waived') waiverUsed = true;
      checks.push({ condition: 'review_kind', kind, result });
    }
    return { missing, uncoveredKinds, stale, checks, waiverUsed, failopen };
  }

  /**
   * 종류 무관 조건(`review_coverage: true`) — 끝난 라운드 1회 이상 · 그 라운드에 열린 critical 0(REQ-API-146). 작업의 최신
   * 커밋을 알면 **그 커밋을 본 세션만** 센다(REQ-API-314). 다른 세션만 있으면 — 앞 커밋이든 커밋 SHA 가 아닌 값이든 —
   * 다시 리뷰받아야 한다. 작업의 커밋을 모를 때만 예전처럼 작업의 모든 세션을 보고 fail-open 을 남긴다.
   */
  private async judgeAnyReview(
    tx: Tx,
    input: { projectId: string; taskId: string; headSha: string | null },
  ): Promise<ReviewJudgement> {
    const missing: string[] = [];
    const stale: StaleReview[] = [];
    let failopen: DoneGateFailopen | null = null;
    const count = async (
      head: string | null,
    ): Promise<{ rounds: number; open_critical: number }> => {
      const headFilter =
        head === null ? sql`` : sql` AND ${sameCommitSql(sql`rs.head_sha`, sql`${head}`)}`;
      const { rows } = await tx.execute<{ rounds: number; open_critical: number }>(sql`
        SELECT count(*)::int AS rounds,
               COALESCE(sum((SELECT count(*) FROM finding f
                              WHERE f.last_session_id = rs.id
                                AND f.severity = 'critical' AND f.status = 'open')), 0)::int
                 AS open_critical
          FROM review_session rs
         WHERE rs.task_id = ${input.taskId} AND rs.state <> 'running'${headFilter}
      `);
      return rows[0] ?? { rounds: 0, open_critical: 0 };
    };
    const reviews = await count(input.headSha);
    let staleSha: string | null = null;
    if (input.headSha === null) {
      failopen = { error: 'commit_unknown', kinds: [] };
    } else if (reviews.rounds === 0) {
      staleSha =
        (
          await latestRoundHeads(tx, {
            projectId: input.projectId,
            taskId: input.taskId,
            kinds: null,
          })
        ).get(null) ?? null;
    }
    if (staleSha !== null && input.headSha !== null) {
      // 커밋 SHA 가 아닌 세션도 다시 리뷰다 — 그 세션이 최신 커밋을 봤는지 알 수 없다(2026-10-15 · 사람 결정)
      const commit = isCommitSha(staleSha);
      missing.push(
        text(commit ? 'task.missing.review_stale' : 'task.missing.review_not_commit', {
          reviewed: shortSha(staleSha),
          head: shortSha(input.headSha),
        }),
      );
      stale.push({
        kind: null,
        head_sha: input.headSha,
        reviewed_sha: staleSha,
        reason: commit ? STALE_REVIEW_REASON.NEWER_COMMIT : STALE_REVIEW_REASON.NOT_A_COMMIT,
      });
    } else if (reviews.rounds === 0) missing.push(text('task.missing.review_coverage'));
    else if (reviews.open_critical > 0) missing.push(text('task.missing.open_critical'));
    return {
      missing,
      uncoveredKinds: [],
      stale,
      checks: [{ condition: 'review_coverage', result: missing.length > 0 ? 'failed' : 'passed' }],
      waiverUsed: false,
      failopen,
    };
  }

  private async findOwnActiveClaim(
    tx: Parameters<Parameters<NervDb['transaction']>[0]>[0],
    taskId: string,
    sessionId: string | null,
  ): Promise<{ claim_id: string; lease_expires_at: Date } | null> {
    if (sessionId === null) return null;
    const { rows } = await tx.execute<{ claim_id: string; lease_expires_at: unknown }>(sql`
      SELECT id AS claim_id, lease_expires_at FROM claim
       WHERE task_id = ${taskId} AND agent_session_id = ${sessionId}
         AND status = 'active' AND lease_expires_at > now()
    `);
    const row = rows[0];
    return row === undefined
      ? null
      : { claim_id: row.claim_id, lease_expires_at: toDate(row.lease_expires_at) };
  }

  /** 표시 키의 접두는 프로젝트 것이다(§5.1). 트랜잭션 안에서 읽어 같은 스냅샷을 본다. */
  /**
   * 기준선 **이름 → id**. 없는 이름은 거부한다.
   *
   * 조용히 NULL 로 만들면 Task 는 만들어지는데 기준 세트가 없다 — 그러면 에이전트는
   * "기준선 맥락" 이라고 지시받고도 최신 버전을 읽게 되고, 그것이 정확히 기준선이
   * 막으려던 상황이다(REQ-API-087).
   */
  private async baselineIdOf(projectId: string, name: string | null): Promise<string | null> {
    if (name === null || name === '') return null;
    const { rows } = await this.db.execute<{ id: string }>(sql`
      SELECT id FROM spec_baseline WHERE project_id = ${projectId} AND name = ${name}
    `);
    const id = rows[0]?.id;
    if (id === undefined) {
      throw new NervError(NERV_ERROR.PRECONDITION, msg('error.spec.baseline_not_found'), {
        kind: 'invalid_input',
        field: 'baseline',
        unknown: [name],
      });
    }
    return id;
  }

  /**
   * 출처 문서가 그 기준선에 있으면 그 핀이 곧 기준 버전이어야 한다(M9 · REQ-API-210).
   * 세트에 없는 문서(기준선 뒤에 만든 것)는 비교할 핀이 없어 통과한다.
   */
  private async assertPinMatches(
    baselineId: string,
    baselineName: string,
    sourceVersionId: string,
  ): Promise<void> {
    const { rows } = await this.db.execute<{
      given_no: number | null;
      pinned_id: string | null;
      pinned_no: number | null;
    }>(sql`
      SELECT gv.version_no AS given_no, i.spec_version_id AS pinned_id, pv.version_no AS pinned_no
        FROM spec_version gv
   LEFT JOIN spec_baseline_item i ON i.baseline_id = ${baselineId} AND i.spec_id = gv.spec_id
   LEFT JOIN spec_version pv ON pv.id = i.spec_version_id
       WHERE gv.id = ${sourceVersionId}
    `);
    const row = rows[0];
    if (row === undefined || row.pinned_id === null || row.pinned_id === sourceVersionId) return;
    throw new NervError(
      NERV_ERROR.PRECONDITION,
      msg('error.task.baseline_pin_mismatch', {
        given: row.given_no ?? '?',
        baseline: baselineName,
        pinned: row.pinned_no ?? '?',
      }),
      {
        kind: 'baseline_pin_mismatch',
        field: 'source_spec_version_id',
        baseline: baselineName,
        given_version_no: row.given_no,
        pinned_version_no: row.pinned_no,
      },
    );
  }

  /**
   * **보관한 문서는 작업의 근거가 되지 않는다**(2026-10-04 · REQ-API-255). 작업 생성과 클레임이 같은
   * 판정을 쓴다 — 후보 목록(`next`)만 거르면 키를 아는 세션은 그대로 잡을 수 있다. 보관은 활성 클레임이
   * 있으면 막히므로, 보관한 뒤에 새로 시작하는 일이 없어야 "아무도 그 문서로 일하지 않는다" 가 지켜진다.
   */
  private async assertBasisLive(
    runner: Tx | NervDb,
    basis: { specVersionId: string | null; requirementId: string | null },
  ): Promise<void> {
    if (basis.specVersionId === null && basis.requirementId === null) return;
    const { rows } = await runner.execute<{ key: string }>(sql`
      SELECT s.key FROM spec s
       WHERE s.archived_at IS NOT NULL
         AND s.id IN (SELECT spec_id FROM spec_version WHERE id = ${basis.specVersionId}
                      UNION ALL
                      SELECT spec_id FROM requirement WHERE id = ${basis.requirementId})
       LIMIT 1
    `);
    const archived = rows[0];
    if (archived === undefined) return;
    throw new NervError(
      NERV_ERROR.PRECONDITION,
      msg('error.task.basis_archived', { spec: archived.key }),
      { kind: 'spec_archived', spec: archived.key },
    );
  }

  private async projectKeyOf(
    tx: Parameters<Parameters<NervDb['transaction']>[0]>[0],
    projectId: string,
  ): Promise<string> {
    const { rows } = await tx.execute<{ key: string }>(
      sql`SELECT key FROM project WHERE id = ${projectId}`,
    );
    const key = rows[0]?.key;
    // eslint-disable-next-line no-restricted-syntax -- 내부 불변식 — 사람에게 보이지 않는다(REQ-CB-022)
    if (key === undefined) throw new Error('프로젝트를 찾지 못했습니다');
    return key;
  }
}

/** 겹침을 에러·이벤트 페이로드용으로 평평하게 — 상대 사용자·hostname·scope 를 그대로 싣는다. */
function toDetail(o: Overlap): Record<string, unknown> {
  return {
    claim_id: o.claimId,
    session_id: o.sessionId,
    task_id: o.taskId,
    user_id: o.userId,
    hostname: o.hostname,
    severity: o.severity,
    overlap: { spec_ids: o.specHit, file_globs: o.fileHit },
  };
}

/**
 * 통계 값 하나 — 숫자가 아니면 `null` 이라 `coalesce` 가 이전 값을 지킨다.
 *
 * 셋 중 하나만 보낸 하트비트가 나머지 둘을 0 으로 지우면, 화면의 `+0 −0` 은 "변경이 없다"
 * 가 아니라 "말하지 않았다" 를 뜻하게 된다 — 두 가지는 다르게 보여야 한다.
 */
function num(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? Math.trunc(value) : null;
}

/**
 * 작업 본문의 지문 — `sha256(body_md)` 의 hex 다(비었으면 빈 문자열의 해시 · 2026-09-28 · 사람 결정 D12 · REQ-API-254).
 * 조회(`body_hash`)와 수정의 비교(`base_hash`)가 같은 함수를 쓴다.
 */
export function bodyHash(body: string | null | undefined): string {
  return createHash('sha256')
    .update(body ?? '', 'utf8')
    .digest('hex');
}

/** 위임 명세 네 칸 — 순서가 지문의 일부다 */
const BRIEF_FIELDS = ['goal_md', 'output_format_md', 'tools_sources_md', 'boundaries_md'] as const;
type BriefFields = Record<(typeof BRIEF_FIELDS)[number], string | null>;

/**
 * **위임 명세의 지문**(2026-10-10 · REQ-API-282) — 네 칸을 순서대로 이어 sha256 을 낸다. 본문 지문(`body_hash`)과
 * 따로 둔다: 본문만 고치는 세션이 명세를 고친 사람 때문에 막히지 않고, 그 반대도 같다
 */
export function briefHash(brief: BriefFields): string {
  return createHash('sha256')
    .update(JSON.stringify(BRIEF_FIELDS.map((f) => brief[f] ?? '')), 'utf8')
    .digest('hex');
}

/** 아직 비어 있는 위임 명세 칸 — 자리표시자도 빈 것이다(REQ-API-131) */
export function briefMissing(brief: BriefFields): string[] {
  return BRIEF_FIELDS.filter((f) => !isDelegationFilled(brief[f]));
}
