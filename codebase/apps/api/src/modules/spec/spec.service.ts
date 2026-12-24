// 스펙 도메인 서비스 — 상태 전이·게이트 판정의 단일 구현 (D-05 · REQ-CB-003)
//
// SpecVersion 은 **불변 스냅샷**이다. 가변인 구간은 draft 하나뿐이고, in_review 진입 시점에
// 본문이 동결된다(spec-workflow §1.2) — DB 트리거가 그것을 최종 강제한다(4.3 §2.13).
// 승인된 버전을 고치는 유일한 경로는 새 draft 를 만드는 것이다.
//
// 에이전트는 **draft 까지만** 만들 수 있다. 승인은 사람이 한다 — 2026-10-11 부터 에이전트 세션에서도
// 사람이 대답으로 승인할 수 있지만(`nerv_spec_approve` · A3 · 토큰의 옵트인 `spec:approve`), 그 판정은
// 결재 쪽(`ApprovalService.approveDirect`) 한 곳이고 이 서비스는 전이만 한다(agent-integration §2.1 원칙 3).

import { Injectable, Logger } from '@nestjs/common';
import {
  bodyChange,
  EVIDENCE_SIGNER_ROLES,
  canCreateSpecType,
  evidenceKind,
  EVIDENCE_NOTE_MAX,
  effectiveGatePolicy,
  implStatus,
  LEASE_HEARTBEAT_GRACE_SECONDS,
  LEASE_TTL_SECONDS,
  memberRole,
  msg,
  NERV_ERROR,
  NERV_EVENT,
  newId,
  normalizeEvidenceNote,
  REQUIREMENT_PREFIX,
  SPEC_APPROVER_ROLES,
  SPEC_SUBMIT_ROLES,
  sizeLabel,
  specType,
  specVersionStatus,
  text,
} from '@nerv/schema';
import type { GateEvidence, SpecReadAs } from '@nerv/schema';
import { policyFingerprint } from '@nerv/schema/keys';
import { createHash } from 'node:crypto';
import { DECIDER_ROLES } from '../approval/approval-policy.js';
import {
  emptyPromiseSql,
  evidenceMissingSql,
  normalizedStatementSql,
  reverifyRequiredSql,
  verifiedEvidenceSql,
} from './impl-status.js';
import { isWrappedBody } from '../../mcp/untrusted.js';
import { sql } from 'drizzle-orm';
import type { SQL } from 'drizzle-orm';
import { sqlArray, sqlSeconds } from '../../common/sql-array.js';
import { entityRef } from '../../common/entity-ref.js';
import { safePathSegment } from '../../common/safe-path.js';
import { renderFrontmatter } from './mirror-frontmatter.js';
import { InjectDb, toDate } from '../../common/database.module.js';
import type { NervDb } from '../../common/database.module.js';
import { NervError } from '../../common/nerv-exception.filter.js';
import { assertHuman } from '../../common/human-only.js';
import type { Actor } from '../../common/human-only.js';
import { assertVocab } from '../../common/query-vocab.js';
import { AttachmentService } from './attachment.service.js';

/**
 * `include` 가 받는 값(REQ-API-081 · REQ-API-088). 목록 밖은 400 으로 거절한다 —
 * 조용히 버리면 호출자는 그 기능이 **없다**고 결론짓는다(실사용 보고 2026-09-04).
 */
const INCLUDE_VALUES = [
  'tasks',
  'comments',
  'attachments',
  // 2026-09-27 사람 결정 M10 · M11 · M15 — 읽은 버전의 링크 · 버전 목록 · 이 문서를 담은 기준선
  'links',
  'versions',
  'baselines',
] as const;

/** `diff_from` 의 본문 줄 차이 상한 — 넘으면 자르고 `body_diff_truncated` 로 알린다(REQ-API-207) */
const DIFF_LINE_CAP = 400;

/** 미러의 조상을 거슬러 오를 깊이 상한 — 트리는 사이클을 막지만 읽는 쪽이 그것만 믿지 않는다(REQ-API-245) */
const ANCESTOR_DEPTH_LIMIT = 64;
import { EventService } from '../event/event.service.js';
import { decideGate, gateEventPayload, inferAxes } from './gate-tier.js';
import type { GateAudit, GateDecision } from './gate-tier.js';
import { SpecCheckService } from './spec-check.service.js';
import { SpecCommentService } from './spec-comment.service.js';
import type { CheckResult } from './spec-check.service.js';
import { readerVersion } from './reader-hash.js';
import { requirementsOf, specDelta } from './spec-delta.js';
import { recomputeImplStatus } from './impl-status.js';
import { ownershipColumns, refuseOwned, releasedOwners, writableBy } from './requirement-owner.js';
import { neighborhood, pruneTree } from './spec-tree.js';
import {
  LATEST_VERSION_ID,
  VERSION_SUMMARY_COLUMNS,
  baselineIdOf,
  resolveBasis,
  resolveSelector,
  taskBasisOf,
  versionOfSpec,
} from './spec-basis.js';
import { SpecRelationService, extractLinkedKeys } from './spec-relation.service.js';
import { linkFindingToCrInTx, lockDriftFinding } from '../review/escalation.js';
import type { DriftFinding } from '../review/escalation.js';
import {
  changeRequestApprovedInTx,
  changeRequestOfVersion,
  changeRequestReturnedInTx,
  changeRequestSubmittedInTx,
  openChangeRequestInTx,
  syncChangeRequestRationale,
} from './change-request.service.js';
import type { RelationSyncResult } from './spec-relation.service.js';

type Tx = Parameters<Parameters<NervDb['transaction']>[0]>[0];

/** 검토 요청(EP-SPEC-10 · `nerv_spec_submit_review`)의 입력 — 바로 승인도 같은 입력으로 제출한다 */
export interface SubmitReviewInput {
  projectId: string;
  specVersionId: string;
  userId: string;
  sessionId?: string | null;
  /** 제출 권한의 축 — 표면이 실어 준다(2026-09-07 · REQ-API-139) */
  roles?: readonly string[];
}

/** 승인 이벤트가 그대로 기록하는 판정 — 티어 · 자동 통과 · 적용 정책 지문(지문이 생기기 전의 제출이면 `null`) */
type ApprovedGate = Pick<GateDecision, 'tier' | 'autoPass'> & { policyFingerprint: string | null };

export interface SubmitReviewResult {
  status: string;
  gate: GateDecision;
  approval_id: string | null;
  /** 사람이 이어서 볼 곳 — 에이전트가 대화에 붙일 딥링크다(E10-S04) */
  web_url: string;
}

/** 정렬 키의 폭과 간격 — 임포터의 `0` + 여섯 자리(`0000007`)와 같은 폭이다(REQ-API-265 · 266) */
const SORT_KEY_WIDTH = 7;
const SORT_KEY_STEP = 10;

export interface SpecTreeNode extends Record<string, unknown> {
  id: string;
  key: string;
  title: string;
  type: string;
  parent_id: string | null;
  sort_key: string;
  doc_status: string | null;
  version_no: number | null;
  /** 보관 시각 — `include_archived` 로 받아 온 목록에서 **어느 것이 보관된 것인지** 화면이 갈라야 한다 */
  archived_at: string | null;
  /** 그 버전이 마지막으로 바뀐 시각 — 목록에서 "손볼 문서" 를 고르는 재료다(REQ-API-183) */
  updated_at: string | null;
  /** 열린 코멘트 수 — 리뷰어가 먼저 볼 문서를 고르는 재료다(REQ-API-183) */
  open_comments: number;
  /**
   * 첨부 수(2026-10-04 · 사람 결정 F1 · REQ-API-261) — **지금 보이는 첨부만** 센다: 올리기를 마쳤고
   * 내리지 않은 것. 문서 화면의 "첨부 N" 과 같은 수다(EP-SPEC-20 의 기본 목록). 첨부는 버전이 아니라
   * 문서에 붙으므로 보기 기준과 상관없이 지금의 수다.
   */
  attachment_count: number;
  /**
   * **보기 기준과 상관없이** 함께 주는 세 값(2026-09-27 · REQ-API-194). 승인본으로 읽는 줄이
   * "이 문서 위에 v4 초안이 있다" 를 표시하려면 가장 새 버전과 최신 승인본의 번호가 필요하다.
   * 버전이 없는 노드(임포터의 골격)는 셋 다 null 이다.
   */
  latest_version_no: number | null;
  latest_status: string | null;
  approved_version_no: number | null;
}

export interface DraftUpsertInput {
  projectId: string;
  /** 기존 스펙에 이어쓰기면 지정. 없으면 새 스펙을 만든다 */
  specId?: string | null;
  /** 주체의 역할 — **생성 가능한 타입**을 가른다(EP-SPEC-07 의 ● / ○) */
  roles?: readonly string[];
  /** 새 스펙 생성 시의 메타 — 기존 spec 에 다른 값이 오면 409(api.md §4) */
  key?: string;
  title?: string;
  type?: string;
  parentId?: string | null;
  bodyMd: string;
  /**
   * 무엇을 왜 바꿨나 — 버전 행에 남는 유일한 사람 말이다.
   *
   * **주지 않으면 앞의 것을 지우지 않는다.** draft 는 여러 번 덮어써지는데, 요약 없는
   * 저장이 앞의 요약을 지우면 마지막 자동 저장 하나가 이력을 비운다.
   */
  changeSummary?: string | undefined;
  /**
   * 선언 관계(`refines`·`depends_on`·`duplicates`·`supersedes`) — 저장 한 번에 확정한다.
   *
   * **주지 않으면 건드리지 않는다.** 본문만 고치는 저장이 매번 관계를 쓸어버리면
   * 아무도 관계를 선언하지 않게 된다. 빈 배열은 "전부 지워라"다.
   * `references` 는 여기 넣지 못한다 — 본문의 링크가 그것의 주인이다.
   */
  relations?: readonly { to: string; kind: string; baseHash?: string | undefined }[] | undefined;
  /**
   * **내가 보고 쓴 본문의 지문**(`nerv_spec_get` 응답의 `content_hash`).
   *
   * 기존 문서를 고칠 때는 **필수이자 유일한** 전제조건이다(2026-08-30 — 사람 결정).
   * 지문은 내용이 바뀌면 함께 바뀐다 — 버전 id 는 초안이 같은 행을 덮어쓰는 동안
   * 변하지 않아 "무엇을 보고 썼는가"를 식별하지 못했다.
   */
  baseHash?: string | undefined;

  /**
   * **남의 리스를 뺏는다**(§1.4h). 리스 보유자는 세션이므로, 죽은 에이전트 세션이 쥔
   * 리스를 사람이 30분씩 기다리지 않게 하는 탈출구다. 뺏어도 본문은 `base_hash` 가 지킨다 —
   * 리스는 신호이고 지문이 자물쇠다.
   */
  takeover?: boolean | undefined;
  /**
   * **본문을 크게 줄이는 것이 의도임을 밝힌다**(2026-10-08 · REQ-API-270). 덮어쓸 본문보다 크게 준 저장은
   * 이것 없이는 거절한다 — 잘린 본문과 의도한 삭제를 서버는 구별할 수 없으므로 부른 쪽이 말한다. 이것을 준
   * 저장은 버전에 확인 기록을 남기고, 사전 검토는 그 초안의 축소를 block 이 아니라 warning 으로 본다.
   */
  allowShrink?: boolean | undefined;
  /**
   * **이 저장이 고치는 발견**(2026-10-16 · 사람 결정 · REQ-API-333 · spec-workflow §3.4). `spec_drift` 태그가 붙은 열린 발견을 주면
   * 이 초안을 감싼 변경 요청에 그 발견을 묶는다 — 처분은 `escalated`(사유 `spec`)이고, CR 이 승인되면 발견은 `fixed`, 거절되면
   * `dismissed` 와 코드 되돌림 작업이 된다. 이 저장이 CR 을 열면 출처는 `spec_drift` 다. 승인본이 없는 문서 · 새 문서에는 줄 수
   * 없다(CR 이 아니다) — 판정은 저장보다 먼저라 거절되면 아무것도 남지 않는다
   */
  findingId?: string | null;
  userId: string;
  sessionId?: string | null;
}

export interface SpecGraphEdge extends Record<string, unknown> {
  from_id: string;
  to_id: string;
  kind: string;
}

/**
 * 스펙 한 건을 가리키는 조건 — **키와 UUID 를 둘 다 받는다**(§1.4b).
 *
 * UUID 로 보이는 값만 `id` 와 견준다. 아무 문자열이나 `::uuid` 로 캐스팅하면 못 읽는 값에서
 * 22P02 가 나고, 그건 "못 찾았다"가 아니라 500 이 된다.
 */
function specMatch(ref: string): SQL {
  const parsed = entityRef(ref);
  return parsed.id === null ? sql`s.key = ${ref}` : sql`s.id = ${parsed.id}`;
}

/** 되돌리기로 만든 버전의 이벤트 칸(REQ-API-308) — 아니면 칸을 두지 않는다 */
function revertedPayload(versionNo: number | null): { reverted_to_version_no?: number } {
  return versionNo === null ? {} : { reverted_to_version_no: Number(versionNo) };
}

@Injectable()
export class SpecService {
  private readonly logger = new Logger(SpecService.name);

  /** 초안 편집 리스 TTL — Task 클레임 리스와 **같은 상수**다(D-04 문서 축 확장) */
  readonly draftLeaseTtlSeconds = LEASE_TTL_SECONDS;

  constructor(
    private readonly events: EventService,
    private readonly checks: SpecCheckService,
    private readonly relationService: SpecRelationService,
    // `include=["comments"]` 하나 때문에 주입한다 — 판정은 그쪽 서비스 한 곳이다(D-05).
    // 질의를 여기에 복사하면 열린 코멘트의 정의가 두 곳이 되고, 두 곳은 반드시 갈라진다.
    private readonly comments: SpecCommentService,
    // 같은 이유로 주입한다 — 첨부 목록의 정의도 한 곳(EP-SPEC-20)이어야 한다
    private readonly attachments: AttachmentService,
    @InjectDb() private readonly db: NervDb,
  ) {}

  /**
   * **본문의 요구사항을 행으로 만든다**(REQ-API-096 · 2026-09-05 사람 결정).
   *
   * 이 자리가 없던 동안 `requirement` 행을 만드는 코드는 **임포터 하나뿐**이었다(실측
   * 2026-09-05). 그래서 웹이나 에이전트로 쓴 스펙에는 요구사항이 없었고, 프로젝트 화면의
   * 구현 현황은 그 프로젝트에서 **영원히 0** 이었다 — 화면 하나가 통째로 죽어 있던 것이다.
   *
   * **추출기는 새로 만들지 않는다.** 저장 응답의 델타가 이미 `requirementsOf()` 로 본문의
   * EARS 줄을 읽고 있다 — 같은 것을 여기서 쓴다. 두 벌이면 "무엇이 요구사항인가" 의 정의가
   * 갈라지고, 그때 화면의 수와 델타의 수가 서로 다른 말을 한다.
   *
   * **초안이 아니라 승인 시점이다.** 초안의 EARS 문장은 아직 약속이 아니고, 이 테이블은
   * 이미 버전 축(`introduced_in_version_id`·`removed_in_version_id`)을 갖고 있어 승인된
   * 버전에 붙이는 것이 자연스럽다.
   *
   * **우선순위는 `must` 로 시작한다.** 본문의 EARS 줄은 그 값을 담지 않아 고를 근거가 없고,
   * 적어 둔 요구사항을 기본으로 낮춰 잡을 이유도 없다(임포터는 프로파일에서 읽는다).
   *
   * 본문에서 사라진 요구사항은 지우지 않고 **이 버전에서 빠졌다고 표시한다** — 기록을 지우는
   * 것이 아니라 언제 빠졌는지를 남기는 것이 이 테이블의 축이다.
   */
  private async syncRequirements(
    tx: Tx,
    input: { projectId: string; specId: string; specVersionId: string },
  ): Promise<{ moved: { ref: string; from_key: string }[] }> {
    const { rows } = await tx.execute<{ body_md: string }>(
      sql`SELECT body_md FROM spec_version WHERE id = ${input.specVersionId}`,
    );
    const found = requirementsOf(rows[0]?.body_md ?? '');

    // **다른 문서가 가진 번호는 덮지 않는다**(2026-10-15 · REQ-API-309). `ON CONFLICT` 가 `spec_id` 를 보지 않던
    // 동안 다른 문서가 같은 번호를 정의해 승인하면 그 문서의 요구사항 문장을 조용히 덮었다(소유는 옛 문서인 채).
    // 소유가 풀린 번호 — 가진 문서의 최신 승인본에서 그 줄이 빠진 것(`removed_in_version_id`) — 는 옮겨 온다.
    // 판정을 갱신 조건에 두어 동시에 승인하는 두 문서도 덮지 못한다(나중 쪽은 갱신된 행이 없어 거절된다).
    // 판정은 `requirement-owner.ts` 한 곳이고 임포터도 같은 것을 쓴다(REQ-IMP-034)
    const releasedFrom = await releasedOwners(tx, {
      projectId: input.projectId,
      specId: input.specId,
      refs: [...found.keys()],
    });
    const refused: string[] = [];
    const moved: { ref: string; from_key: string }[] = [];

    for (const [ref, statement] of found) {
      const { rows: written } = await tx.execute<{ id: string }>(sql`
        INSERT INTO requirement (id, project_id, spec_id, ref, statement_md, priority,
                                 introduced_in_version_id, current_version_id)
        VALUES (${newId()}, ${input.projectId}, ${input.specId}, ${ref}, ${statement},
                'must'::requirement_priority, ${input.specVersionId}, ${input.specVersionId})
        ON CONFLICT (project_id, ref) DO UPDATE
              SET -- 소유 · 들어온 버전 · 살아 있음(빠졌다가 돌아온 요구사항은 다시 살아 있는 것으로 본다)
                  ${ownershipColumns(input.specId, input.specVersionId)},
                  statement_md = ${statement},
                  -- **문장이 바뀐 시각**(2026-09-26 · REQ-API-190). 검증 서명은 그 문장에 대한
                  -- 것이라, 이 시각보다 앞선 서명은 지금 문장을 보증하지 않는다. 공백·서식만
                  -- 바뀐 것은 바뀐 것으로 치지 않는다
                  statement_changed_at = CASE
                    WHEN ${normalizedStatementSql(sql`requirement.statement_md`)}
                         IS DISTINCT FROM ${normalizedStatementSql(sql`${statement}::text`)}
                    THEN now() ELSE requirement.statement_changed_at END,
                  current_version_id = ${input.specVersionId}
          WHERE ${writableBy(input.specId)}
        RETURNING id
      `);
      if (written.length === 0) refused.push(ref);
      else if (releasedFrom.has(ref)) moved.push({ ref, from_key: releasedFrom.get(ref) ?? '' });
    }
    await refuseOwned(tx, input.projectId, refused, (refs) =>
      msg('error.spec.requirement_owned', { refs }),
    );

    // 문장이 바뀐 요구사항은 다시 파생한다 — 옛 문장에 한 서명으로 선 검증은 여기서 풀린다.
    // `now()` 는 트랜잭션의 시작 시각이라 위에서 찍은 값과 같다
    const { rows: restated } = await tx.execute<{ id: string }>(sql`
      SELECT id FROM requirement WHERE spec_id = ${input.specId} AND statement_changed_at = now()
    `);
    for (const row of restated) await recomputeImplStatus(tx, row.id);

    // 본문에서 사라진 것 — 지우지 않고 이 버전에서 빠졌다고 적는다. 이것이 소유가 풀리는 자리다(REQ-API-309)
    await tx.execute(sql`
      UPDATE requirement
         SET removed_in_version_id = ${input.specVersionId}
       WHERE spec_id = ${input.specId} AND removed_in_version_id IS NULL
         AND NOT (ref = ANY(${sqlArray([...found.keys()], 'text')}))
    `);
    return { moved };
  }

  /**
   * 기준선 이름 → id. **없는 이름은 거절이지 무시가 아니다**(REQ-API-082 와 같은 규율).
   *
   * 조용히 기본으로 떨어뜨리면 사람은 그 세트를 읽었다고 믿는다 — `nerv_spec_get` 이
   * 이미 같은 판정을 하고 있고(§EP-SPEC-03), 목록도 같은 답을 줘야 한다.
   */
  private async baselineId(input: {
    projectId: string;
    baseline?: string | null;
  }): Promise<string> {
    return baselineIdOf(this.db, input.projectId, input.baseline ?? '');
  }

  /**
   * nerv_spec_tree · EP-SPEC-01
   *
   * `root`(고정 ID 또는 UUID)·`depth`·`status`·`type` 으로 좁힐 수 있다. **아무것도 없으면
   * 전 계층**이다 — 화면은 그것을 쓴다(screens.md REQ-WEB-044: 깊이는 성능 장치가 아니다).
   *
   * 성질(`status`·`type`)로 거른 결과에는 **조상이 함께 온다**(REQ-API-092·093) — 매칭만
   * 남기면 부모를 잃은 노드가 생기고, 받는 쪽은 트리를 그릴 수 없다. 조상은 `matched: false`
   * 로 갈린다. 두 성질을 함께 주면 AND 다.
   *
   * 좁히기 판정이 여기 있는 이유는 표면이 둘이기 때문이다(REST·MCP · D-05). 도구 쪽에
   * 복사하면 두 표면이 같은 인자를 다르게 해석하게 되고, 그때 갈라진 쪽을 아무도 못 본다.
   */
  async tree(input: {
    projectId: string;
    includeArchived?: boolean;
    root?: string | null;
    depth?: number | null;
    /** 현재 버전의 문서 상태 — 여럿이면 OR. 어휘 밖은 거절이지 무시가 아니다(REQ-API-074) */
    statuses?: readonly string[] | null;
    /** 스펙 종류 6종 — `statuses` 와 함께 오면 AND 다(다른 축이므로 서로를 좁힌다) */
    types?: readonly string[] | null;
    /** 기준선 이름 — 주면 **그 세트가 담은 문서만**, 그때 핀된 버전으로 준다(REQ-API-098) */
    baseline?: string | null;
    /**
     * 보기 기준 — `approved`(기본) · `latest`(REQ-API-193). `latest` 면 줄마다 번호가 가장 큰
     * 버전을 읽어 **승인본 위의 초안**이 상태와 번호에 그대로 나온다. 기준선과 함께 받지 않는다.
     */
    basis?: string | null;
    /**
     * 작업의 기준선으로 본다(M7 · REQ-API-203) — 기준선이 없는 작업이면 승인본이다.
     * `basis` · `baseline` 과 배타다.
     */
    task?: string | null;
  }): Promise<SpecTreeNode[]> {
    const basis = resolveBasis({
      basis: input.basis ?? null,
      baseline: input.baseline ?? null,
      task: input.task ?? null,
    });
    const baselineName =
      input.task != null && input.task !== ''
        ? (await taskBasisOf(this.db, input.projectId, input.task)).baseline
        : (input.baseline ?? null);
    // **기준선과 상태 필터는 함께 받지 않는다**(2026-09-27 사람 결정 M12 · REQ-API-208). 기준선이 묶은
    // 버전은 시간이 지나면 "대체됨" 이 되어, `status=approved` 로 거르면 세트의 문서가 조용히 빠졌다.
    // 세트는 담을 때 전부 승인본이었으므로 거를 뜻도 없다(화면은 이미 필터를 숨긴다).
    if (baselineName != null && input.statuses != null && input.statuses.length > 0) {
      throw new NervError(NERV_ERROR.PRECONDITION, msg('error.spec.status_with_baseline'), {
        kind: 'invalid_input',
        field: 'status',
        conflict: ['status', input.task != null && input.task !== '' ? 'task' : 'baseline'],
      });
    }
    const archived = input.includeArchived === true ? sql`` : sql` AND s.archived_at IS NULL`;

    // **기준선은 세트다.** 고르면 그 세트가 담은 문서만, 담을 때의 버전으로 보여야 한다 —
    // 그 뒤에 만들어진 문서가 섞이면 그것은 기준선이 아니라 "지금"이다(2026-09-05 사람 지적).
    // 4.5 §2.4 (4)는 처음부터 그렇게 적고 있었고 목록만 그것을 따르지 않았다.
    const baselineId =
      baselineName == null ? null : await this.baselineId({ ...input, baseline: baselineName });
    // 버전도 그 세트의 것이다 — 제목·자리는 지금 것이지만 "어느 판인가"는 스냅샷을 따른다.
    // 기준선이 없으면 보기 기준이 정한다(승인본 · 최신 — REQ-API-193)
    const { versionId, member: pinned } = versionOfSpec(basis, baselineId);
    const version = sql`sv.id = ${versionId}`;

    const { rows } = await this.db.execute<SpecTreeNode>(sql`
      SELECT s.id, s.key, s.title, s.type::text AS type, s.parent_id, s.sort_key,
             s.archived_at, sv.status::text AS doc_status, sv.version_no,
             -- **행이 무엇을 손봐야 하는지 말한다**(2026-09-24 — UI/UX 검토 SPEC-13 · REQ-API-183). 명세의
             -- 행(§2.4 — 타입·상태·현재 버전·최근 갱신·열린 코멘트 수) 중 뒤의 둘이 응답에 없었다
             coalesce(sv.updated_at, sv.created_at) AS updated_at,
             (SELECT count(*)::int FROM spec_comment c
               WHERE c.spec_id = s.id AND c.status = 'open') AS open_comments,
             -- 첨부 수(REQ-API-261) — 문서 화면의 "첨부 N" 과 같은 집합: 올리기를 마쳤고 내리지 않은 것
             (SELECT count(*)::int FROM attachment att
               WHERE att.spec_id = s.id AND att.committed_at IS NOT NULL
                 AND att.hidden_at IS NULL) AS attachment_count,
             ${VERSION_SUMMARY_COLUMNS}
        FROM spec s
   LEFT JOIN spec_version sv ON ${version}
       WHERE s.project_id = ${input.projectId}${archived}${pinned}
       ORDER BY s.sort_key, s.key
    `);
    const depth = input.depth ?? null;
    // 음수·소수·NaN 은 "뿌리만" 으로 조용히 떨어진다 — 잘못 적은 질의가 빈 트리로 보인다
    if (depth !== null && (!Number.isInteger(depth) || depth < 0)) {
      throw new NervError(NERV_ERROR.PRECONDITION, msg('error.mcp.invalid_input'), {
        kind: 'invalid_input',
        field: 'depth',
        wrong_type: ['depth'],
      });
    }
    // 어휘의 정본은 `@nerv/schema` 의 enum 이다 — 목록을 여기에 다시 적지 않는다(D-05)
    const statuses =
      input.statuses == null || input.statuses.length === 0
        ? null
        : assertVocab([...input.statuses], specVersionStatus.enumValues, 'status');
    const types =
      input.types == null || input.types.length === 0
        ? null
        : assertVocab([...input.types], specType.enumValues, 'type');
    const pruned = pruneTree(rows, { root: input.root ?? null, depth, statuses, types });
    // **없는 문서를 가리켰으면 전체를 주지 않는다.** 성공 응답에 전체 트리를 실으면 그것은
    // "그 문서 밑에 이만큼 있다"로 읽힌다 — 오타가 사실이 되는 자리다.
    if (pruned === null) {
      throw new NervError(NERV_ERROR.PRECONDITION, msg('error.spec.not_found'), {
        kind: 'not_found',
        field: 'root',
        spec: input.root,
      });
    }
    return pruned;
  }

  /**
   * EP-SPEC-19 — 중심에서 hop 이내의 부분 그래프(`nerv_spec_tree` 의 `around`·`hops`).
   *
   * 관계 간선을 타고 퍼진다 — 계층(`root`·`depth`)과는 **다른 축**이라 섞어 받지 않는다.
   */
  async neighborhood(input: {
    projectId: string;
    includeArchived?: boolean;
    around: string;
    hops: number;
    /**
     * 기준선 — **관계 축과 섞이지 않는다**(2026-09-05 · REQ-API-090).
     *
     * `around` 는 "어디 근처인가" 를 묻고 기준선은 "어느 시점의 어느 세트인가" 를 정한다.
     * 좁히기 축이 아니라 스냅샷 선택자라, `root`·`depth` 처럼 배타로 막을 것이 아니라
     * **함께 적용된다**: 그 세트가 담은 문서들 안에서 중심의 이웃을 준다.
     *
     * 이 인자를 도구에 더하면서 여기까지 나르지 않아, `{around, baseline}` 은 거절도
     * 적용도 되지 않고 조용히 버려졌다 — REQ-API-090 으로 이름 붙인 실패 모양을 그
     * 두 커밋 뒤에 다시 만든 것이다.
     */
    baseline?: string | null;
    /** 보기 기준 — 트리와 같은 뜻이다(REQ-API-193) */
    basis?: string | null;
    /** 작업의 기준선 — 트리와 같은 뜻이다(REQ-API-203) */
    task?: string | null;
  }): Promise<{ nodes: SpecTreeNode[]; edges: SpecGraphEdge[] }> {
    const graph = await this.graph({
      projectId: input.projectId,
      ...(input.includeArchived === undefined ? {} : { includeArchived: input.includeArchived }),
      ...(input.baseline == null ? {} : { baseline: input.baseline }),
      ...(input.basis == null ? {} : { basis: input.basis }),
      ...(input.task == null ? {} : { task: input.task }),
    });
    const near = neighborhood(graph, input.around, input.hops);
    if (near === null) {
      throw new NervError(NERV_ERROR.PRECONDITION, msg('error.spec.not_found'), {
        kind: 'not_found',
        field: 'around',
        spec: input.around,
      });
    }
    return near;
  }

  /**
   * EP-SPEC-19 — 프로젝트 전역 그래프(노드 + 간선)를 **한 번에** 준다.
   *
   * 트리와 관계를 두 번에 나눠 받으면 그 사이에 문서가 생기거나 사라졌을 때 **끝점이 없는
   * 간선**이 화면에 남는다. 그래프는 한 시점의 스냅샷이어야 읽을 수 있다.
   *
   * 노드는 트리와 같은 모양이다 — 화면이 계층(부모)과 참조(간선)를 같은 좌표계에 그린다.
   */
  async graph(input: {
    projectId: string;
    includeArchived?: boolean;
    root?: string | null;
    depth?: number | null;
    statuses?: readonly string[] | null;
    types?: readonly string[] | null;
    baseline?: string | null;
    /** 보기 기준 — 표 · 그래프도 목록과 같은 버전을 읽는다(REQ-API-193) */
    basis?: string | null;
    /** 작업의 기준선(REQ-API-203) */
    task?: string | null;
  }): Promise<{ nodes: SpecTreeNode[]; edges: SpecGraphEdge[] }> {
    const nodes = await this.tree(input);
    const visible = new Set(nodes.map((node) => node.id));
    const { rows } = await this.db.execute<SpecGraphEdge>(sql`
      SELECT r.from_spec_id AS from_id, r.to_spec_id AS to_id, r.kind::text AS kind
        FROM spec_relation r
       WHERE r.project_id = ${input.projectId}
       ORDER BY r.from_spec_id, r.to_spec_id, r.kind
    `);
    // **순서를 정해서 준다**(2026-09-27 · REQ-WEB-245) — 순서가 없던 동안 같은 데이터가 요청마다
    // 다른 순서로 올 수 있었고, 배치는 입력 순서만 달라도 그림이 바뀐다(시드를 고정하고 간선만
    // 섞어도 노드가 평균 143px 움직였다). 화면도 정렬하지만, 같은 요청에는 같은 응답이 맞다.
    // 아카이브 등으로 노드에서 빠진 끝점은 간선도 함께 뺀다 — 허공을 가리키는 선을 만들지 않는다
    return { nodes, edges: rows.filter((e) => visible.has(e.from_id) && visible.has(e.to_id)) };
  }

  /** nerv_spec_get · EP-SPEC-03 — 기준 버전 지정 조회를 지원한다(agent-integration §2.4) */
  async get(input: {
    projectId: string;
    /** 고정 ID(스펙 키 — 형식은 프로젝트가 정한다) 또는 UUID — 둘 다 받는다(§1.4b) */
    specKey: string;
    versionNo?: number | null;
    /**
     * 기준선 이름 — 그 세트가 이 스펙에 묶어 둔 버전을 읽는다(REQ-API-087).
     *
     * 선택자(`basis` · `versionNo` · `baseline` · `task`)는 **하나만** 받는다 — 판정은
     * `resolveSelector` 한 곳이다(REQ-API-196 · 203).
     */
    baseline?: string | null;
    /**
     * 곁들여 실을 것(REQ-API-081). 카탈로그는 처음부터 `include[]` 를 적고 있었지만 도구도
     * 서비스도 받지 않아 **스킬이 코멘트를 나열할 방법이 없었다**(실측 2026-09-03:
     * 스펙 158·요구사항 739 가 도는 프로젝트에서 사람 코멘트가 0건이다).
     * `requirements` 는 늘 실린다 — 옵션으로 두면 기존 호출이 조용히 얇아진다.
     */
    include?: readonly string[] | null;
    /**
     * 보기 기준(REQ-API-193) — `latest` 면 번호가 가장 큰 버전을 읽는다(승인본 위의 초안 · 검토 중).
     */
    basis?: string | null;
    /**
     * **작업의 기준으로 읽는다**(2026-09-27 사람 결정 M7 · REQ-API-203). 그 작업의 출처 문서면 기준
     * 버전을, 아니면 작업 기준선이 묶은 버전을, 기준선에도 없으면 최신 승인본을 읽고 무엇으로 읽었는지
     * `read_as` 로 알린다. 구현 흐름의 스킬 넷이 같은 규칙을 문장으로 되풀이하던 것을 여기 한 곳에 둔다.
     */
    task?: string | null;
    /**
     * **이 버전과 무엇을 견줄까**(M11 · REQ-API-207) — 셋 중 하나: 최신 승인본(`basis: 'approved'`) ·
     * 버전 번호 · 기준선 이름. 초안을 고치는 쪽이 "승인본 · 기준선에서 무엇이 바뀌었나" 를 도구 하나로 본다.
     */
    diffFrom?: {
      basis?: string | null;
      version?: number | null;
      baseline?: string | null;
    } | null;
  }): Promise<Record<string, unknown>> {
    const selector = resolveSelector({
      basis: input.basis ?? null,
      baseline: input.baseline ?? null,
      versionNo: input.versionNo ?? null,
      task: input.task ?? null,
    });
    // 어휘는 먼저 본다 — 읽고 나서 거절하면 그 사이의 조회가 헛일이다
    const include = new Set(assertVocab(input.include ?? [], INCLUDE_VALUES, 'include'));

    // **버전이 없는 노드도 문서다.** 임포터의 골격 배치는 디렉터리에서 area 노드를 만들고
    // 본문 파일이 없으면 버전 행을 만들지 않는다 — 그런 노드가 트리에는 보이는데
    // `nerv_spec_get` 은 **"스펙을 찾을 수 없습니다"** 라고 답했다(실측 2026-08-30:
    // clemvion `channel-web-chat` — 자식 둘을 거느린 영역이 도구로는 읽히지 않았다).
    // 그건 "없다"가 아니라 "아직 본문이 없다"이므로 문서를 먼저 찾고 버전은 LEFT JOIN 한다.
    const { rows: found } = await this.db.execute<{ id: string; key: string }>(sql`
      SELECT s.id, s.key FROM spec s
       WHERE s.project_id = ${input.projectId} AND ${specMatch(input.specKey)}
    `);
    const specRow = found[0];
    if (specRow === undefined) {
      throw new NervError(NERV_ERROR.PRECONDITION, msg('error.spec.not_found'), {
        kind: 'not_found',
        spec: input.specKey,
      });
    }
    const specId = specRow.id;

    // **무엇으로 읽는가** — 선택자를 버전 하나로 푼다. 기준선(작업의 기준선 포함)에 이 문서가
    // 없으면 오류가 아니다: 나중에 만들어진 문서가 그렇다. 그때는 최신 승인본으로 떨어지되
    // `read_as: 'approved_fallback'` · `baseline_pinned: false` 로 그 사실을 말한다 — 없는 이름을
    // 조용히 기본으로 떨어뜨리면 사람은 그 세트를 읽었다고 믿는다(REQ-API-082).
    let pinnedVersionId: string | null = null;
    // 작업으로 읽으면 아래에서 셋 중 하나로 정해진다 — 처음 값은 쓰이지 않는다
    let readAs: SpecReadAs = selector.kind === 'task' ? 'approved_fallback' : selector.kind;
    let baselineName: string | null = null;
    let taskKey: string | null = null;
    const pinOf = async (baselineId: string): Promise<string | null> => {
      const { rows: pin } = await this.db.execute<{ spec_version_id: string }>(sql`
        SELECT spec_version_id FROM spec_baseline_item
         WHERE baseline_id = ${baselineId} AND spec_id = ${specId}
      `);
      return pin[0]?.spec_version_id ?? null;
    };
    if (selector.kind === 'baseline') {
      baselineName = selector.name;
      pinnedVersionId = await pinOf(await baselineIdOf(this.db, input.projectId, selector.name));
      readAs = pinnedVersionId === null ? 'approved_fallback' : 'baseline';
    } else if (selector.kind === 'task') {
      const basis = await taskBasisOf(this.db, input.projectId, selector.task);
      taskKey = basis.task_key;
      baselineName = basis.baseline;
      if (basis.source_spec_id === specId && basis.source_version_id !== null) {
        pinnedVersionId = basis.source_version_id;
        readAs = 'task_basis';
      } else if (basis.baseline_id !== null) {
        pinnedVersionId = await pinOf(basis.baseline_id);
        readAs = pinnedVersionId === null ? 'approved_fallback' : 'task_baseline';
      } else {
        // 기준선 없는 작업의 주변 문서 — 그 시점으로 되돌려 읽을 방법이 도구에는 없다.
        // 최신 승인본으로 읽고, 그렇게 읽었다는 사실을 준다(스킬이 기록한다)
        readAs = 'approved_fallback';
      }
    }

    // **기본은 최신 approved 다**(EP-SPEC-03 · REQ-WEB-011). current_version_id 를 그냥 주면
    // 초안이 기본 화면에 뜨고, 그러면 "승인된 것"과 "쓰는 중인 것"의 구분이 화면에서 사라진다
    // — 문서 축 분리(D-02)의 요점이 거기다. 승인본이 아직 없는 새 스펙만 draft 로 떨어진다.
    const latestApproved = sql`coalesce(
      (SELECT a.id FROM spec_version a
        WHERE a.spec_id = s.id AND a.status = 'approved'
        ORDER BY a.version_no DESC LIMIT 1),
      s.current_version_id)`;
    const pick =
      pinnedVersionId !== null
        ? sql`sv.id = ${pinnedVersionId}`
        : selector.kind === 'version'
          ? sql`sv.spec_id = s.id AND sv.version_no = ${selector.versionNo}`
          : selector.kind === 'latest'
            ? sql`sv.id = ${LATEST_VERSION_ID}`
            : sql`sv.id = ${latestApproved}`;

    const { rows } = await this.db.execute<Record<string, unknown>>(sql`
      SELECT s.id AS spec_id, s.key, s.title, s.type::text AS type, s.archived_at,
             -- **메타의 지금 값**(2026-09-28 · REQ-WEB-267). 메타 다이얼로그가 부모 · 정렬 키 ·
             -- 주인 역할을 고치게 하려면 지금 무엇인지부터 보여야 한다 — 없던 동안 부모 칸은
             -- 빈 입력이었고 정렬 키 · 주인 역할은 칸 자체가 없었다
             (SELECT p.key FROM spec p WHERE p.id = s.parent_id) AS parent_key,
             s.sort_key, s.owner_role::text AS owner_role,
             sv.id AS version_id, sv.version_no, sv.status::text AS doc_status, sv.body_md,
             -- **읽은 내용의 지문**. 다음 저장이 이것을 base_hash 로 되돌려 주면 서버는
             -- "그 사이 아무도 안 바꿨다"를 확인할 수 있다(§1.4g — 비교-교환)
             encode(sv.content_hash, 'hex') AS content_hash,
             sv.superseded_by_version_id,
             -- 곁줄(시안) — 누가 언제 승인했는가. 이 문서의 무게를 한 줄로 말한다
             sv.approved_at, sv.updated_at, u.display_name AS approved_by_name,
             -- **이 버전을 기다리는 결재**(2026-09-24 — UI/UX 검토 SPEC-02 · REQ-API-182). 검토 중인 문서를
             -- 연 사람에게 화면이 "결재는 받은 요청의 그 카드에서" 라고 말하고 그리로 데려가려면 카드가
             -- 무엇인지 알아야 한다. 결정되지 않은 가장 최근 것 하나다
             (SELECT a.id FROM approval a
               WHERE a.subject_type = 'spec_version' AND a.subject_id = sv.id AND a.decision IS NULL
               ORDER BY a.requested_at DESC LIMIT 1) AS pending_approval_id,
             -- **어느 버전을 읽었든 이 문서의 가장 새 버전과 최신 승인본**(REQ-API-194). 초안을 읽는
             -- 쪽은 "승인본은 v3" 을, 기준선으로 읽는 쪽은 "그 뒤에 승인된 v5" 를 알아야 한다
             ${VERSION_SUMMARY_COLUMNS}
        FROM spec s
   LEFT JOIN spec_version sv ON ${pick}
   LEFT JOIN "user" u ON u.id = sv.approved_by_user_id
       WHERE s.id = ${specId}
    `);
    const spec = rows[0] as Record<string, unknown>;

    // **없는 버전은 거절이다**(M6 · REQ-API-202). LEFT JOIN 이라 문서 행만 오고 본문이 빈 문자열로
    // 채워졌다 — "그 버전은 비어 있다" 로 읽히는 조용한 성공이었다(§1.4e)
    if (selector.kind === 'version' && spec['version_id'] == null) {
      throw new NervError(NERV_ERROR.PRECONDITION, msg('error.spec.version_missing'), {
        kind: 'not_found',
        field: 'version',
        version: selector.versionNo,
        latest_version_no: spec['latest_version_no'] ?? null,
      });
    }

    const body = typeof spec['body_md'] === 'string' ? spec['body_md'] : '';
    const { requirements, source: requirementsSource } = await this.requirementsFor(spec, body);

    // **파생 Task 는 요청해야 온다.** 화면의 영향 미리보기가 이 값을 세는데 응답에 없어
    // 언제나 "0건" 이라 말했다(실측 2026-09-03: 파생 Task 를 가진 스펙 86개, 최대 29건).
    const tasks = include.has('tasks')
      ? (
          await this.db.execute<Record<string, unknown>>(sql`
            SELECT t.id, t.key, t.title, t.status::text AS status
              FROM task t
              JOIN spec_version sv ON sv.id = t.source_spec_version_id
             -- 보관한 작업은 이 문서의 영향 범위가 아니다(REQ-API-286)
             WHERE t.project_id = ${input.projectId} AND sv.spec_id = ${specId}
               AND t.archived_at IS NULL
             ORDER BY t.created_at DESC
          `)
        ).rows
      : undefined;

    const comments = include.has('comments')
      ? await this.comments.list({ projectId: input.projectId, specKey: specRow.key })
      : undefined;

    // 첨부는 **매달았는지 확인할 길**이다. 에이전트가 `nerv_spec_attach` 로 올릴 수는
    // 있는데 되읽을 수 없으면 "올렸다" 를 스스로 검증하지 못한다(실사용 보고 2026-09-04).
    const attachments = include.has('attachments')
      ? await this.attachments.list({ projectId: input.projectId, specKey: specRow.key })
      : undefined;

    // **읽은 버전 본문의 링크**(M10 · REQ-API-206) — 관계 표는 버전이 없고 초안을 저장할 때마다
    // 바뀐다. 기준선으로 구현하는 쪽이 "이 버전이 실제로 가리키는 문서" 를 같은 기준으로 읽게 한다.
    const links = include.has('links')
      ? await this.linksOf(input.projectId, specRow.key, body, readAs, baselineName)
      : undefined;

    // **버전 목록**(M11 · REQ-API-207) — 거절로 돌아온 초안 · 검토 중 개정판을 에이전트가 찾는 길이다
    const versions = include.has('versions')
      ? await this.versions({ projectId: input.projectId, specKey: specRow.key })
      : undefined;

    // **이 문서를 담은 기준선**(M15 · REQ-API-209) — 기준선 뒤의 수정이 어느 세트와 멀어지는지 본다
    const baselines = include.has('baselines')
      ? (
          await this.db.execute<Record<string, unknown>>(sql`
            SELECT b.name, sv.version_no, sv.status::text AS status
              FROM spec_baseline_item i
              JOIN spec_baseline b ON b.id = i.baseline_id
              JOIN spec_version sv ON sv.id = i.spec_version_id
             WHERE i.spec_id = ${specId}
             ORDER BY b.created_at
          `)
        ).rows
      : undefined;

    const diff =
      input.diffFrom == null
        ? undefined
        : await this.diffFromRead(input.projectId, specRow.key, specId, spec, input.diffFrom);

    // **초안 저장이 견줄 버전**(M2 · REQ-API-198). 번호만 준다 — 지문을 주면 읽지 않은 버전의 지문을
    // 그대로 `base_hash` 로 보내는 길이 열려 비교-교환(§1.4g)이 뜻을 잃는다.
    const editBase = await this.editBaseOf(specId);

    // **참조 갱신은 이벤트가 안다**(REQ-WEB-037 · 2026-09-03). 화면은 "앞선 버전이 있으면"
    // 으로 판정하고 있었는데 그것은 **모든 초안에서 참이라** 배지가 늘 켜져 있었다
    // (실측 2026-09-03: 초안 26버전 중 26버전 점등 — 오탐률 100%). 늘 켜진 경고는 아무도 읽지
    // 않는다. 서버는 이미 참조 전파에서 `spec.recheck_requested` 를 발행하고 있었으므로
    // (§3.3 — 이 DB 에 413건), 판정은 **이 버전을 마지막으로 쓴 뒤 그 신호가 왔는가** 다.
    const { rows: recheck } = await this.db.execute<{ n: number; keys: string[] }>(sql`
      SELECT count(*)::int AS n,
             coalesce(array_agg(DISTINCT src.key) FILTER (WHERE src.key IS NOT NULL), '{}') AS keys
        FROM event e
   LEFT JOIN spec src ON src.id = (e.payload ->> 'because_of')::uuid
       WHERE e.project_id = ${input.projectId}
         AND e.type = ${NERV_EVENT.SPEC_RECHECK_REQUESTED}
         AND e.subject_id = ${specId}
         AND e.occurred_at > ${spec['updated_at'] as string}
    `);

    // **변경 요청**(2026-10-16 · REQ-API-332) — 읽은 버전을 감싼 CR 과, 이 문서에 지금 열린 CR. 승인본을 읽은 사람도 그 위에
    // 제안이 진행 중인지 알고 그 CR 로 간다
    const readCr =
      typeof spec['version_id'] === 'string'
        ? await changeRequestOfVersion(this.db, input.projectId, spec['version_id'])
        : null;
    const { rows: openCrs } = await this.db.execute<{ version_id: string }>(sql`
      SELECT proposed_version_id AS version_id FROM change_request
       WHERE spec_id = ${specId} AND status IN ('open', 'in_review')
    `);
    const openCr =
      openCrs[0] === undefined
        ? null
        : await changeRequestOfVersion(this.db, input.projectId, openCrs[0].version_id);

    return {
      ...spec,
      // 본문이 없는 노드는 빈 본문이다 — null 을 그대로 흘리면 화면이 "null" 을 쓴다
      body_md: body,
      change_request: readCr,
      open_change_request: openCr,
      requirements,
      // **요구사항이 어디서 왔나**(M5 · REQ-API-201) — 최신 승인본을 읽었으면 지금의 행이고,
      // 옛 버전 · 기준선 · 초안을 읽었으면 그 버전 본문에서 뽑은 것이다
      requirements_source: requirementsSource,
      ...(tasks === undefined ? {} : { tasks }),
      ...(comments === undefined ? {} : { comments }),
      ...(attachments === undefined ? {} : { attachments }),
      ...(links === undefined ? {} : { links }),
      ...(versions === undefined ? {} : { versions }),
      ...(baselines === undefined ? {} : { baselines }),
      ...(diff === undefined ? {} : { diff }),
      // 배지가 무엇 때문에 켜졌는지까지 준다 — "낡았다" 만으로는 어디를 볼지 모른다
      recheck: { count: recheck[0]?.n ?? 0, specs: recheck[0]?.keys ?? [] },
      // 기준 버전이 이미 지나간 버전이면 표시한다 — 재브리핑의 신호다(§2.4)
      basis_superseded: spec['superseded_by_version_id'] != null,
      // **무엇으로 읽었나**(M2 · REQ-API-198) — 늘 준다. 옛 서버는 이 필드가 없다(스킬의 호환 문장)
      read_as: readAs,
      ...editBase,
      // 보기 기준을 명시했으면 되돌려 준다 — 받은 쪽이 무엇으로 읽었는지 확인할 수 있게
      ...(input.basis == null || input.basis === ''
        ? {}
        : { basis: selector.kind === 'latest' ? 'latest' : 'approved' }),
      ...(taskKey === null ? {} : { task: taskKey }),
      // **그 세트가 이 문서를 담고 있었는가.** 담고 있지 않으면 최신 approved 로 떨어지는데,
      // 그 사실을 말하지 않으면 읽는 쪽은 기준선을 읽었다고 믿는다.
      ...(baselineName === null
        ? {}
        : {
            baseline: baselineName,
            baseline_pinned: readAs === 'baseline' || readAs === 'task_baseline',
          }),
    };
  }

  /**
   * **읽은 버전의 요구사항**(2026-09-27 · M5 · REQ-API-201).
   *
   * 요구사항 행은 승인할 때마다 최신 승인본의 문장으로 덮인다. 그래서 옛 버전 · 기준선 · 초안을
   * 읽어도 요구사항은 늘 최신 승인본의 것이었고, 구현 스킬의 "새 버전에서 내 요구사항이 바뀌었나"
   * 판정은 두 번 읽어도 같은 목록을 받아 늘 "변화 없음" 이었다. 최신 승인본을 읽었을 때만 행을
   * 주고, 그 밖에는 그 버전 본문에서 뽑는다. 구현 상태는 고정 ID 로 지금 행과 잇는다.
   */
  private async requirementsFor(
    spec: Record<string, unknown>,
    body: string,
  ): Promise<{ requirements: Record<string, unknown>[]; source: 'current_rows' | 'version_body' }> {
    // 구현 상태의 출처를 함께 준다(2026-10-15 · REQ-API-312) — `import` 면 작업이 없어 파생하지 않은 임포트 값이다
    const { rows: current } = await this.db.execute<Record<string, unknown>>(sql`
      SELECT ref, statement_md, priority::text AS priority, impl_status::text AS impl_status,
             impl_status_source::text AS impl_status_source, removed_in_version_id
        FROM requirement WHERE spec_id = ${spec['spec_id'] as string}
       ORDER BY ref
    `);
    const readsRows =
      spec['version_id'] == null ||
      (spec['approved_version_no'] != null && spec['version_no'] === spec['approved_version_no']);
    if (readsRows) {
      return {
        requirements: current
          .filter((r) => r['removed_in_version_id'] == null)
          .map(({ removed_in_version_id: _removed, ...r }) => r),
        source: 'current_rows',
      };
    }
    const byRef = new Map(current.map((r) => [String(r['ref']), r]));
    return {
      requirements: [...requirementsOf(body)].map(([ref, statement]) => {
        const row = byRef.get(ref);
        return {
          ref,
          statement_md: statement,
          priority: row?.['priority'] ?? null,
          impl_status: row?.['impl_status'] ?? null,
          impl_status_source: row?.['impl_status_source'] ?? null,
          // 지금 살아 있는 요구사항인가 — 기준선에만 있던 것 · 초안에서 새로 적은 것은 거짓이다
          in_current: row !== undefined && row['removed_in_version_id'] == null,
        };
      }),
      source: 'version_body',
    };
  }

  /**
   * 초안 저장이 견줄 버전 — 열린 초안, 없으면 읽는 사람의 기본(최신 승인본)(REQ-API-198).
   * 검토 중인 개정판이 있고 열린 초안이 없으면 저장이 막힌다(M4 · REQ-API-200) — 그 사실을 준다.
   */
  private async editBaseOf(specId: string): Promise<Record<string, unknown>> {
    const { rows } = await this.db.execute<{
      version_no: number;
      status: string;
      approval_id: string | null;
    }>(sql`
      SELECT sv.version_no, sv.status::text AS status,
             (SELECT a.id FROM approval a
               WHERE a.subject_type = 'spec_version' AND a.subject_id = sv.id AND a.decision IS NULL
               ORDER BY a.requested_at DESC LIMIT 1) AS approval_id
        FROM spec_version sv
       WHERE sv.spec_id = ${specId} AND sv.status IN ('draft', 'in_review')
       ORDER BY (sv.status = 'draft') DESC, sv.version_no DESC
       LIMIT 1
    `);
    const open = rows[0];
    if (open?.status === 'draft') {
      return { edit_base_version_no: open.version_no, edit_base_status: 'draft' };
    }
    if (open?.status === 'in_review') {
      return {
        edit_base_version_no: null,
        edit_base_status: null,
        edit_blocked_by: { version_no: open.version_no, approval_id: open.approval_id },
      };
    }
    const reader = await readerVersion(this.db, specId);
    return {
      edit_base_version_no: reader?.version_no ?? null,
      edit_base_status: reader?.status ?? null,
    };
  }

  /**
   * 읽은 버전 본문이 링크로 가리키는 문서들 — 이 문서를 읽은 **같은 기준**으로 본 버전(REQ-API-206).
   * 기준선(작업의 기준선 포함)으로 읽었으면 그 세트의 버전, 최신이면 최신, 그 밖에는 최신 승인본이다.
   */
  private async linksOf(
    projectId: string,
    selfKey: string,
    body: string,
    readAs: string,
    baselineName: string | null,
  ): Promise<Record<string, unknown>[]> {
    const keys = extractLinkedKeys(body, selfKey);
    if (keys.length === 0) return [];
    const baselineId =
      baselineName === null ? null : await baselineIdOf(this.db, projectId, baselineName);
    const latestApproved = sql`coalesce(
      (SELECT a.id FROM spec_version a
        WHERE a.spec_id = s.id AND a.status = 'approved'
        ORDER BY a.version_no DESC LIMIT 1),
      s.current_version_id)`;
    const pin =
      baselineId === null
        ? sql`NULL::uuid`
        : sql`(SELECT i.spec_version_id FROM spec_baseline_item i
                WHERE i.baseline_id = ${baselineId} AND i.spec_id = s.id)`;
    const version =
      baselineId !== null
        ? sql`coalesce(${pin}, ${latestApproved})`
        : readAs === 'latest'
          ? LATEST_VERSION_ID
          : latestApproved;
    const { rows } = await this.db.execute<Record<string, unknown>>(sql`
      SELECT s.key, s.title, sv.version_no, sv.status::text AS doc_status,
             (${pin}) IS NOT NULL AS in_baseline
        FROM spec s
   LEFT JOIN spec_version sv ON sv.id = ${version}
       WHERE s.project_id = ${projectId} AND s.key IN (${sql.join(
         keys.map((k) => sql`${k}`),
         sql`, `,
       )})
    `);
    const byKey = new Map(rows.map((r) => [String(r['key']), r]));
    return keys.map((key) => {
      const row = byKey.get(key);
      if (row === undefined) return { key, missing: true };
      const { in_baseline: inBaseline, ...rest } = row;
      return baselineId === null ? rest : { ...rest, in_baseline: inBaseline === true };
    });
  }

  /**
   * 읽은 버전과 견줄 버전의 차이(M11 · REQ-API-207) — EP-SPEC-06 과 같은 계산이다(D-05).
   * 본문 줄 차이는 400줄에서 자르고 잘랐다고 말한다 — 컨텍스트 예산은 에이전트의 것이다.
   */
  private async diffFromRead(
    projectId: string,
    specKey: string,
    specId: string,
    spec: Record<string, unknown>,
    from: { basis?: string | null; version?: number | null; baseline?: string | null },
  ): Promise<Record<string, unknown>> {
    const given = [
      ...(from.basis != null && from.basis !== '' ? ['basis'] : []),
      ...(from.version != null ? ['version'] : []),
      ...(from.baseline != null && from.baseline !== '' ? ['baseline'] : []),
    ];
    if (given.length !== 1 || (from.basis != null && from.basis !== 'approved')) {
      throw new NervError(NERV_ERROR.PRECONDITION, msg('error.mcp.invalid_input'), {
        kind: 'invalid_input',
        field: 'diff_from',
        allowed: ['basis:approved', 'version:<n>', 'baseline:<name>'],
      });
    }
    let fromNo: number | null;
    if (from.version != null) fromNo = from.version;
    else if (from.baseline != null) {
      const baselineId = await baselineIdOf(this.db, projectId, from.baseline);
      const { rows } = await this.db.execute<{ version_no: number }>(sql`
        SELECT sv.version_no FROM spec_baseline_item i
          JOIN spec_version sv ON sv.id = i.spec_version_id
         WHERE i.baseline_id = ${baselineId} AND i.spec_id = ${specId}
      `);
      fromNo = rows[0]?.version_no ?? null;
      if (fromNo === null) {
        throw new NervError(NERV_ERROR.PRECONDITION, msg('error.spec.version_missing'), {
          kind: 'not_found',
          field: 'diff_from.baseline',
          baseline: from.baseline,
        });
      }
    } else {
      fromNo = typeof spec['approved_version_no'] === 'number' ? spec['approved_version_no'] : null;
      if (fromNo === null) {
        throw new NervError(NERV_ERROR.PRECONDITION, msg('error.spec.version_missing'), {
          kind: 'not_found',
          field: 'diff_from.basis',
        });
      }
    }
    const toNo = typeof spec['version_no'] === 'number' ? spec['version_no'] : null;
    const diff = await this.diff({ projectId, specKey, fromVersionNo: fromNo, toVersionNo: toNo });
    const lines = Array.isArray(diff['body_diff']) ? (diff['body_diff'] as unknown[]) : [];
    return lines.length > DIFF_LINE_CAP
      ? { ...diff, body_diff: lines.slice(0, DIFF_LINE_CAP), body_diff_truncated: true }
      : diff;
  }

  /**
   * nerv_spec_draft_upsert · EP-SPEC-07·08.
   *
   * 세 가지가 이 메서드 안에 있다: **초안 편집 리스**(D-04 문서 축 확장) ·
   * **base_hash 비교-교환**(§1.4g) · **불변 스냅샷 규칙**(draft 밖은 못 고친다).
   * 리스는 1차 사전 조정이고 지문이 데이터 유실의 최후 방어선이다 — 역할이 달라 둘 다 있다.
   */
  /**
   * 이벤트에 실을 **스펙 키**. 봉투의 `subject_id` 는 버전·스펙 UUID 라 화면의 쿼리 키
   * (고정 ID)와 축이 다르다 — 키가 없으면 무효화가 목표를 못 맞춘다(screens.md §1.4).
   */
  private async keyOfSpec(tx: Tx, specId: string): Promise<string | null> {
    const { rows } = await tx.execute<{ key: string }>(
      sql`SELECT key FROM spec WHERE id = ${specId}`,
    );
    return rows[0]?.key ?? null;
  }

  /** 같은 것을 버전 id 로 찾을 때 */
  private async keyOfVersion(tx: Tx, versionId: string): Promise<string | null> {
    const { rows } = await tx.execute<{ key: string }>(
      sql`SELECT s.key FROM spec_version sv JOIN spec s ON s.id = sv.spec_id WHERE sv.id = ${versionId}`,
    );
    return rows[0]?.key ?? null;
  }

  /**
   * 참조(키 또는 UUID)를 스펙 UUID 로 바꾼다. 빈 값이면 null 그대로 — "안 준 것"이다.
   *
   * 키로 왔는데 그런 스펙이 없으면 **못 찾았다고 말한다**. 조용히 null 로 떨어뜨리면
   * `parent_id` 오타가 "최상위에 만들기"로 둔갑한다.
   */
  private async resolveSpecId(
    tx: Tx,
    projectId: string,
    ref: string | null,
  ): Promise<string | null> {
    const parsed = entityRef(ref);
    if (parsed.id !== null) return parsed.id;
    if (parsed.key === null) return null;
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
    return found;
  }

  /**
   * 부모가 **살아 있는지** 본다 — 보관된 부모 아래에 문서를 두면 그 문서는 어느 목록에도
   * 없다(트리는 부모를 못 찾아 버리고, 기본 목록은 부모째 빠져 있다). 복원에 이미 같은
   * 규칙이 있었는데(`parent_archived`) 생성·이동에는 없어서, 실제로 만들 수 있었다
   * (실측 2026-08-29 — 보관된 부모 아래 생성 201, 그 뒤 트리 응답에 부모 없는 노드가 남았다).
   */
  private async requireLiveParent(tx: Tx, parentId: string | null): Promise<void> {
    if (parentId === null) return;
    const { rows } = await tx.execute<{ archived_at: unknown; key: string }>(
      sql`SELECT archived_at, key FROM spec WHERE id = ${parentId}`,
    );
    if (rows[0]?.archived_at != null) {
      throw new NervError(NERV_ERROR.PRECONDITION, msg('error.spec.parent_archived'), {
        kind: 'parent_archived',
        parent: rows[0].key,
      });
    }
  }

  /**
   * 고정 ID는 프로젝트 안에서 유일하다 — 이미 쓰이고 있으면 만들지 않는다(2026-08-30 사람 결정).
   *
   * **덮어쓰지도, 이어쓰지도 않는다.** 같은 키로 온 생성은 대개 "이미 있는 줄 몰랐다"이고,
   * 그때 조용히 남의 문서에 이어 쓰는 것이 가장 나쁘다. 어느 문서가 그 키를 쥐고 있는지
   * 딥링크로 알려주면 부른 쪽이 읽고 정한다.
   *
   * 동시에 들어온 두 생성은 이 검사를 둘 다 통과할 수 있다 — 그 자리는 유니크 인덱스가
   * 잡는다(`spec_key_uq` → §1.4a 의 `unique_violation`). 검사는 흔한 길의 말이고,
   * 인덱스가 자물쇠다.
   */
  private async requireFreeKey(tx: Tx, projectId: string, key: string): Promise<void> {
    const { rows } = await tx.execute<{ id: string; archived_at: unknown }>(
      sql`SELECT id, archived_at FROM spec WHERE project_id = ${projectId} AND key = ${key}`,
    );
    const taken = rows[0];
    if (taken === undefined) return;
    throw new NervError(NERV_ERROR.PRECONDITION, msg('error.spec.key_taken'), {
      kind: 'key_taken',
      key,
      spec_id: taken.id,
      // 보관된 문서가 키를 쥔 경우가 있다 — 그때 답은 새로 만드는 것이 아니라 복구다
      archived: taken.archived_at != null,
      web_url: await this.webUrl(tx, projectId, taken.id),
    });
  }

  async draftUpsert(input: DraftUpsertInput): Promise<Record<string, unknown>> {
    // **포장은 본문이 아니다**(REQ-API-153). 편집 절차가 `nerv_spec_get` → 고침 → upsert 라,
    // MCP 가 씌운 비신뢰 경계를 벗기지 않고 그대로 보내면 본문에 태그가 박제된다. 조용히
    // 벗기지 않는 것은 결정이다(§1.4e) — 벗기면 "경계 안에 무엇을 넣어도 저장된다" 가 되고,
    // 그때부터 그 경계는 아무것도 뜻하지 않는다. REST(EP-SPEC-08)도 같은 판정을 지난다(D-05).
    if (input.bodyMd !== undefined && isWrappedBody(input.bodyMd)) {
      throw new NervError(NERV_ERROR.PRECONDITION, msg('error.spec.wrapped_body'), {
        kind: 'invalid_input',
        field: 'body_md',
        reason: 'wrapped_body',
      });
    }
    // 어휘의 정본은 `@nerv/schema` 다 — 모르는 값은 거절이지 500 이 아니다(REQ-API-112)
    const specTypeValue =
      input.type === undefined ? null : assertVocab([input.type], specType.enumValues, 'type')[0];
    return this.events.transact(async (tx, emit) => {
      // **키로 왔든 UUID 로 왔든 같은 스펙을 가리킨다**(§1.4b). 예전에는 이 자리가 UUID 만
      // 받았고, 바로 옆 `nerv_spec_get` 은 키만 받았다 — 같은 이름의 인자가 도구마다 다른
      // 것을 뜻하면 에이전트는 실패로 배운다.
      let specId = await this.resolveSpecId(tx, input.projectId, input.specId ?? null);
      // 기존 문서를 고치는 저장인가 — 그때만 base_hash 를 요구한다(새 문서에는 기준이 없다)
      const isExisting = specId !== null;
      let created = false;
      if (specId !== null) await this.requireLiveSpec(tx, input.projectId, specId);

      if (specId === null) {
        if (input.key === undefined || input.title === undefined || input.type === undefined) {
          throw new NervError(NERV_ERROR.PRECONDITION, msg('error.spec.missing_fields'), {
            kind: 'missing_meta',
          });
        }
        // **역할이 타입을 가른다**(EP-SPEC-07). designer 는 design 을, developer 는
        // convention·adr 을 만든다. qa 가 만드는 것은 리뷰이지 스펙이 아니다(2026-08-23).
        // 권한(`spec:draft`)는 "초안을 쓸 수 있는가"이고 이것은 "무엇을 시작할 수 있는가"다 —
        // 다른 물음이라 따로 판정한다.
        if (!canCreateSpecType(input.roles ?? [], input.type)) {
          throw new NervError(NERV_ERROR.FORBIDDEN, msg('error.spec.type_not_allowed'), {
            kind: 'spec_type_not_allowed',
            type: input.type,
            roles: input.roles ?? [],
          });
        }
        const parentId = await this.resolveSpecId(tx, input.projectId, input.parentId ?? null);
        await this.requireLiveParent(tx, parentId);
        await this.requireFreeKey(tx, input.projectId, input.key);
        specId = newId();
        // **새 문서는 형제의 맨 뒤다**(2026-10-04 · 사람 결정 M3 · REQ-API-266). 정렬 키를 비워 두던 동안
        // 빈 값이 가장 앞에 정렬돼, 에이전트가 만든 문서가 늘 형제의 맨 앞에 끼어들었다
        const sortKey = await this.nextSortKey(tx, input.projectId, parentId);
        await tx.execute(sql`
          INSERT INTO spec (id, project_id, parent_id, type, key, title, sort_key)
          VALUES (${specId}, ${input.projectId}, ${parentId}, ${specTypeValue}::spec_type,
                  ${input.key}, ${input.title}, ${sortKey})
        `);
        created = true;
      } else if (
        input.parentId !== undefined ||
        input.type !== undefined ||
        input.title !== undefined
      ) {
        // REQ-API-021 — **메타는 이 경로로 못 바꾼다.** 트리 구조는 거버넌스 대상이라
        // EP-SPEC-15 가 전담한다(api.md §2.2). 조용히 무시하지 않는 이유는 그쪽이 더
        // 나쁘기 때문이다: 부른 쪽은 옮겨졌다고 믿고 다음 일을 한다.
        // 같은 값이면 통과시킨다 — 멱등 재호출이 여기서 걸리면 안 된다.
        await this.assertMetaUnchanged(tx, input.projectId, specId, input);
      }

      // **고치는 발견이 있으면 저장보다 먼저 본다**(2026-10-16 · REQ-API-333) — 거절되면 본문도 남지 않는다. 묶는 것은 저장 뒤다
      const driftFinding =
        input.findingId == null || input.findingId === ''
          ? null
          : await this.driftFindingFor(tx, input.projectId, specId, created, input.findingId);

      const draft = await this.currentDraft(tx, specId);

      // 편집 리스 — 같은 **세션**이면 이어쓰기, 남의 리스는 `takeover` 없이는 하드 차단(§1.4h)
      const seized =
        draft === null
          ? false
          : await this.assertDraftLease(tx, draft, {
              userId: input.userId,
              sessionId: input.sessionId ?? null,
              takeover: input.takeover === true,
            });

      // **검토 중인 개정판이 있으면 새 초안을 만들지 않는다**(2026-09-27 사람 결정 M4 · REQ-API-200).
      // 예전에는 열린 초안이 없으면 승인본의 지문과 견줘, 검토 중인 개정판을 건너뛴 새 초안이 경고 없이
      // 생겼고(계보는 그 개정판을 가리켰다) 개정판이 거절되면 초안이 둘이 됐다. "가변 구간은 초안
      // 하나" 라는 문서 축의 규칙대로, 결재가 끝나거나 거절되어 초안으로 돌아오면 그 위에서 잇는다.
      if (isExisting && draft === null) await this.assertNoReview(tx, input.projectId, specId);

      // **비교-교환**(§1.4g). 부른 쪽이 말하는 것은 **"어느 내용을 보고 썼는가" 하나**다.
      // "어느 행에서 갈라졌는가"(계보)는 서버가 아는 사실이라 묻지 않는다 — 예전에는
      // `base_version` 으로 물었는데, 초안은 같은 행을 덮어쓰므로 그 답은 아무것도 막지
      // 못했다(실측에서 세 세션이 다 성공하고 둘이 글을 잃었다).
      const currentVersion = !isExisting
        ? null
        : draft !== null
          ? {
              version_no: Number(draft.version_no),
              status: 'draft',
              content_hash: draft.content_hash,
            }
          : await readerVersion(tx, specId);
      const current = currentVersion?.content_hash ?? null;
      // **다시 읽을 곳을 함께 준다**(M3 · REQ-API-199). 오류에 버전 번호가 없어서, 스킬대로 "다시 읽기"
      // 를 하면 기본(승인본)을 또 받았다 — 초안이 있는 문서에서는 같은 거절이 되풀이됐다.
      const rereadAt = async (): Promise<Record<string, unknown>> =>
        currentVersion === null
          ? {}
          : {
              current_version_no: currentVersion.version_no,
              current_status: currentVersion.status,
              reread: {
                tool: 'nerv_spec_get',
                args: {
                  spec_id: await this.keyOfSpec(tx, specId),
                  version: currentVersion.version_no,
                },
              },
              web_url: await this.webUrl(tx, input.projectId, specId, currentVersion.version_no),
            };
      // **지킬 내용이 있을 때만 지문을 요구한다.** 예전 조건은 "기존 스펙이면"이었는데,
      // 임포터의 골격 노드는 스펙 행만 있고 버전이 없다 — 견줄 지문이 없는데 지문을
      // 요구하니 에이전트는 얻을 수 없는 값을 내놓아야 했고(그 문서의 get 은 "없다"고
      // 답했다), 아무 문자열이나 넣으면 통과했다. 필수를 흉내만 낸 자리였다(실측 2026-08-30).
      if (current !== null) {
        if (input.baseHash == null || input.baseHash === '') {
          throw new NervError(NERV_ERROR.PRECONDITION, msg('error.spec.base_hash_required'), {
            kind: 'base_hash_required',
            current_hash: current,
            ...(await rereadAt()),
          });
        }
        if (input.baseHash !== current) {
          // 재시도가 아니라 **다시 읽고 다시 얹는 것**이 답이다 — 같은 본문으로 다시 부르면
          // 그건 덮어쓰기다. 그래서 현재 지문과 그 버전을 다시 읽는 호출을 함께 준다.
          throw new NervError(NERV_ERROR.PRECONDITION, msg('error.spec.stale_body'), {
            kind: 'stale_body',
            current_hash: current,
            received: input.baseHash,
            ...(await rereadAt()),
          });
        }
      }

      // 덮어쓰기 **전의** 본문 — 델타의 기준이자 빈 본문 방어의 근거다.
      // draft 는 이 UPDATE 뒤에 이전 본문을 남기지 않으므로 지금 읽어 두어야 한다.
      const previousBody =
        draft === null
          ? null
          : ((
              await tx.execute<{ body_md: string }>(
                sql`SELECT body_md FROM spec_version WHERE id = ${draft.id}`,
              )
            ).rows[0]?.body_md ?? null);

      // **빈 본문으로 덮어쓰지 않는다.** draft 는 가변 구간이라 이전 본문이 남지 않는다 —
      // 여기서 통과시키면 이름을 잘못 적은 호출 하나가 그 문서를 지운다(실측 2026-08-30).
      // 새로 만드는 문서의 빈 본문은 막지 않는다: `area` 는 본문 없이 자리만 잡는다.
      if (draft !== null && input.bodyMd.trim() === '') {
        if ((previousBody ?? '').trim() !== '') {
          throw new NervError(NERV_ERROR.PRECONDITION, msg('error.spec.empty_body'), {
            kind: 'empty_body',
            spec_version_id: draft.id,
          });
        }
      }

      // **크게 줄이는 저장은 밝힌 것만 받는다**(2026-10-08 · REQ-API-270). 빈 본문 방어는 **빈** 본문만 막았다 —
      // 34.7KB 용어 사전이 484바이트 조각으로(편집 스크립트 결함), 86KB 문서가 앞 40줄로(생성 도중 끊긴 도구
      // 호출) 덮였고 서버는 둘 다 받았다(clemvion 실측). 견주는 것은 **이 저장이 덮어쓸 본문**이다 — 이어쓰기면 지금
      // 초안, 새 초안이면 직전 버전. 잃는 것이 그것이기 때문이다. 잘린 본문과 의도한 삭제는 서버가 구별할 수 없어
      // 부른 쪽이 `allow_shrink` 로 말한다(실측에서 의도한 쪽은 용어 사전을 하위 문서 12편으로 나눈 한 번이었다).
      const priorVersion =
        isExisting && draft === null
          ? ((
              await tx.execute<{ id: string; body_md: string }>(sql`
                SELECT id, body_md FROM spec_version
                 -- 버린 초안은 계보가 아니다(2026-10-16) — 그 위에서 갈라지지 않는다
                 WHERE spec_id = ${specId} AND status <> 'discarded'
                 ORDER BY version_no DESC LIMIT 1
              `)
            ).rows[0] ?? null)
          : null;
      const overwritten = draft !== null ? previousBody : (priorVersion?.body_md ?? null);
      const change = overwritten === null ? null : bodyChange(overwritten, input.bodyMd);
      if (change !== null && change.shrunk.length > 0 && input.allowShrink !== true) {
        throw new NervError(
          NERV_ERROR.PRECONDITION,
          msg('error.spec.body_shrunk', {
            before: sizeLabel(change.before.bytes),
            after: sizeLabel(change.after.bytes),
          }),
          {
            kind: 'body_shrunk',
            body_change: change,
            // 의도한 삭제면 다시 보낼 인자 — 아니면 `reread` 대로 다시 읽어 전체 본문으로 보낸다
            allow_with: 'allow_shrink',
            ...(await rereadAt()),
          },
        );
      }
      // **확인 기록은 직전 버전보다 크게 줄어든 초안에만 남긴다** — 사전 검토(`base-continuity`)가 견주는 그 기준이다.
      // 습관처럼 `allow_shrink` 를 붙인 저장이 미리 기록을 남겨 두면, 나중에 확인 없이 줄어든 본문이 사전 검토에서
      // warning 으로 지나간다. "지금 초안보다 줄었다" 로 남기면 같은 구멍이 열린다: 10KB 직전 버전 위에서 30KB 로
      // 키운 초안을 12KB 로 줄이며 남긴 기록이, 그 뒤 확인 없이 4KB 까지 줄어든 초안을 덮는다(코드 검토 지적).
      // 새 초안이면 `change` 가 곧 직전 버전과 견준 값이다.
      const shrinkAcknowledged =
        input.allowShrink === true &&
        (draft === null
          ? (change?.shrunk.length ?? 0) > 0
          : await this.shrunkFromBase(tx, draft.id, input.bodyMd));
      // 이벤트에는 **이 저장이 확인 인자로 지나간 축소**를 남긴다 — 누가 언제 지웠는지 되짚을 곳이다
      const shrinkAllowed =
        shrinkAcknowledged || (input.allowShrink === true && (change?.shrunk.length ?? 0) > 0);

      const hash = createHash('sha256').update(input.bodyMd, 'utf8').digest('hex');
      const leaseExpires = new Date(Date.now() + this.draftLeaseTtlSeconds * 1000);

      if (draft !== null) {
        // 무변경 저장은 새 버전을 만들지 않는다 — content_hash 가 그것을 판정한다
        await tx.execute(sql`
          UPDATE spec_version
             SET body_md = ${input.bodyMd}, content_hash = decode(${hash}, 'hex'),
                 change_summary_md = coalesce(${input.changeSummary ?? null}, change_summary_md),
                 -- **본문이 바뀐 시각**이지 저장된 시각이 아니다. 요약만 고치는 저장이나
                 -- 리스 갱신에 시계가 움직이면 "언제 바뀌었나"가 거짓이 된다.
                 updated_at = CASE
                   WHEN content_hash IS DISTINCT FROM decode(${hash}, 'hex') THEN now()
                   ELSE updated_at
                 END,
                 edit_lease_user_id = ${input.userId},
                 edit_lease_session_id = ${input.sessionId ?? null},
                 edit_lease_expires_at = ${leaseExpires.toISOString()},
                 -- 처음 확인한 사람과 시각을 남긴다 — 한 번 남긴 기록은 그 버전에서 지우지 않는다
                 shrink_ack_at = CASE WHEN ${shrinkAcknowledged}::boolean THEN coalesce(shrink_ack_at, now())
                                      ELSE shrink_ack_at END,
                 shrink_ack_user_id = CASE WHEN ${shrinkAcknowledged}::boolean
                                           THEN coalesce(shrink_ack_user_id, ${input.userId}::uuid)
                                           ELSE shrink_ack_user_id END
           WHERE id = ${draft.id} AND content_hash = decode(${draft.content_hash}, 'hex')
        `);
        const relations = await this.syncRelations(tx, input.projectId, specId, input.bodyMd);
        const declared = await this.syncDeclared(tx, input.projectId, specId, input.relations);
        const delta = specDelta(previousBody, input.bodyMd);
        // 변경 요약이 바뀌었으면 CR 의 이유도 맞춘다(REQ-API-328)
        await syncChangeRequestRationale(tx, draft.id, input.changeSummary);

        // **같은 draft 를 다시 저장해도 알린다**(2026-08-29 개정 — 사람 보고).
        // 예전에는 여기서 아무 이벤트도 내지 않았다("리스 갱신만" — api.md EP-SPEC-08).
        // 그런데 에이전트가 스펙을 쓰는 방식이 대부분 이 경로라, 본문이 바뀌어도 화면은
        // 새로고침 전에는 알 수 없었다. 새 버전이 생긴 것이 아니므로 이름이 다르다.
        await emit({
          // 요약은 **이벤트에도** 싣는다 — 버전 행은 마지막 상태만 남지만 이벤트는 매번 남는다.
          // 40번 덮어쓴 draft 에서 "무엇이 바뀌었나"를 되짚을 수 있는 곳은 여기뿐이다.
          payload: {
            ...(input.changeSummary === undefined ? {} : { change_summary: input.changeSummary }),
            // 뺏었으면 남긴다 — 리스를 넘긴 쪽이 나중에 "왜 내 자리가 사라졌나"를 물을 곳이다
            ...(seized ? { takeover: true } : {}),
            // 봉투에는 **수**만 싣는다 — 본문은 이벤트에 담지 않는다(D-14)
            lines_added: delta.lines.added,
            lines_removed: delta.lines.removed,
            // 크게 줄인 것을 확인한 저장이면 남긴다 — 나중에 "누가 언제 지웠나" 를 되짚을 곳이다(REQ-API-270)
            ...(shrinkAllowed ? { shrink_allowed: true } : {}),
          },
          type: NERV_EVENT.SPEC_DRAFT_UPDATED,
          projectId: input.projectId,
          subjectType: 'spec_version',
          subjectId: draft.id,
          subjectKey: await this.keyOfSpec(tx, specId),
          actorUserId: input.userId,
          actorSessionId: input.sessionId ?? null,
          isAgent: input.sessionId != null,
          toState: 'draft',
        });

        const linkedFinding =
          driftFinding === null
            ? null
            : await this.linkDriftFinding(tx, emit, {
                projectId: input.projectId,
                specId,
                versionId: draft.id,
                finding: driftFinding,
                userId: input.userId,
                sessionId: input.sessionId ?? null,
                changeSummary: input.changeSummary ?? null,
              });
        return {
          spec_id: specId,
          spec_version_id: draft.id,
          version_no: draft.version_no,
          created: false,
          // 다음 저장의 base_hash — 응답이 주지 않으면 에이전트는 매번 다시 읽어야 한다
          content_hash: hash,
          delta,
          // 덮어쓴 본문과 견준 크기 · 제목 · 요구사항(REQ-API-270) — `shrunk` 가 비어 있지 않으면 확인하고 줄인 것이다
          body_change: change,
          relations: { ...relations, declared },
          // 이 초안을 감싼 변경 요청(REQ-API-332) — 승인본이 없는 문서면 null 이다
          change_request: await changeRequestOfVersion(tx, input.projectId, draft.id),
          // 묶은 발견(REQ-API-333) — 준 저장에만 온다
          ...(linkedFinding === null ? {} : { finding: linkedFinding }),
          // 방금 쓴 **그 초안**을 연다 — 승인본 위의 초안이면 기본 주소는 승인본에 선다
          web_url: await this.webUrl(tx, input.projectId, specId, Number(draft.version_no)),
        };
      }

      const { rows: last } = await tx.execute<{ max: number | null }>(
        sql`SELECT max(version_no) AS max FROM spec_version WHERE spec_id = ${specId}`,
      );
      const versionNo = Number(last[0]?.max ?? 0) + 1;
      const versionId = newId();
      // **계보는 시스템이 채운다**(2026-08-30 사람 결정). 예전에는 부른 쪽이 `base_version` 으로
      // 선언했는데, 부른 쪽은 "무엇을 보고 썼는가"를 지문으로 이미 말하고 있다(§1.4g).
      // 어느 버전에서 갈라져 나왔는가는 서버가 아는 사실이지 물어볼 일이 아니다. 그 버전은 축소 판정이 이미
      // 읽어 두었다(`priorVersion` — 같은 트랜잭션의 가장 큰 번호다).
      const baseVersionId = priorVersion?.id ?? null;

      await tx.execute(sql`
        INSERT INTO spec_version (id, spec_id, version_no, status, body_md, content_hash,
                                  change_summary_md,
                                  author_user_id, author_session_id, base_version_id,
                                  edit_lease_user_id, edit_lease_session_id, edit_lease_expires_at,
                                  shrink_ack_at, shrink_ack_user_id)
        VALUES (${versionId}, ${specId}, ${versionNo}, 'draft', ${input.bodyMd},
                decode(${hash}, 'hex'), ${input.changeSummary ?? null},
                ${input.userId}, ${input.sessionId ?? null},
                ${baseVersionId}, ${input.userId}, ${input.sessionId ?? null},
                ${leaseExpires.toISOString()},
                ${shrinkAcknowledged ? sql`now()` : null},
                ${shrinkAcknowledged ? input.userId : null})
      `);
      if (created) {
        await tx.execute(
          sql`UPDATE spec SET current_version_id = ${versionId} WHERE id = ${specId}`,
        );
      }

      await emit({
        payload: {
          ...(input.changeSummary === undefined ? {} : { change_summary: input.changeSummary }),
          ...(shrinkAllowed ? { shrink_allowed: true } : {}),
        },
        type: NERV_EVENT.SPEC_DRAFT_CREATED,
        projectId: input.projectId,
        subjectType: 'spec_version',
        subjectId: versionId,
        subjectKey: await this.keyOfSpec(tx, specId),
        actorUserId: input.userId,
        actorSessionId: input.sessionId ?? null,
        isAgent: input.sessionId != null,
        toState: 'draft',
      });

      const relations = await this.syncRelations(tx, input.projectId, specId, input.bodyMd);
      const declared = await this.syncDeclared(tx, input.projectId, specId, input.relations);
      // **승인본 위의 새 초안은 변경 요청이다**(2026-10-16 · 사람 결정 D1 · REQ-API-328) — 서버가 연다. 새 문서는 승인본이 없다
      const changeRequest = created
        ? null
        : await openChangeRequestInTx(tx, emit, {
            projectId: input.projectId,
            specId,
            versionId,
            userId: input.userId,
            sessionId: input.sessionId ?? null,
            changeSummary: input.changeSummary ?? null,
            // 발견을 고치려고 연 CR 은 구현에서 거슬러 온 제안이다(REQ-API-333)
            ...(driftFinding === null ? {} : { origin: 'spec_drift' as const }),
          });
      const linkedFinding =
        driftFinding === null
          ? null
          : await this.linkDriftFinding(tx, emit, {
              projectId: input.projectId,
              specId,
              versionId,
              finding: driftFinding,
              userId: input.userId,
              sessionId: input.sessionId ?? null,
              changeSummary: input.changeSummary ?? null,
            });
      // 새 버전의 기준은 **직전 버전**이다. 첫 버전이면 기준이 없으니 전부 새로 쓴 것이다.
      return {
        spec_id: specId,
        spec_version_id: versionId,
        version_no: versionNo,
        created: true,
        content_hash: hash,
        delta: specDelta(priorVersion?.body_md ?? null, input.bodyMd),
        body_change: change,
        relations: { ...relations, declared },
        change_request:
          changeRequest === null
            ? null
            : await changeRequestOfVersion(tx, input.projectId, versionId),
        ...(linkedFinding === null ? {} : { finding: linkedFinding }),
        web_url: await this.webUrl(tx, input.projectId, specId, Number(versionNo)),
      };
    });
  }

  /**
   * **저장이 고치려는 발견을 판정한다**(2026-10-16 · REQ-API-333) — 저장보다 먼저. `spec_drift` 태그가 붙은 열린 발견이어야 하고,
   * 발견이 유래 스펙을 알면 지금 고치는 문서여야 하며, 그 문서에 승인본이 있어야 한다(그래야 이 초안이 CR 이다).
   */
  private async driftFindingFor(
    tx: Tx,
    projectId: string,
    specId: string,
    created: boolean,
    findingRef: string,
  ): Promise<DriftFinding> {
    const ref = entityRef(findingRef);
    if (ref.id === null) {
      throw new NervError(NERV_ERROR.PRECONDITION, msg('error.review.finding_not_found'), {
        kind: 'not_found',
        field: 'finding_id',
        finding_id: findingRef,
      });
    }
    const finding = await lockDriftFinding(tx, projectId, ref.id);
    if (finding.spec_id !== null && finding.spec_id !== specId) {
      const other = (await this.keyOfSpec(tx, finding.spec_id)) ?? finding.spec_id;
      throw new NervError(
        NERV_ERROR.PRECONDITION,
        msg('error.review.finding_other_spec', { spec: other }),
        { kind: 'finding_other_spec', finding_id: finding.id, spec: other },
      );
    }
    const { rows } = await tx.execute<{ id: string }>(sql`
      SELECT id FROM spec_version WHERE spec_id = ${specId} AND status = 'approved' LIMIT 1
    `);
    if (created || rows[0] === undefined) {
      throw new NervError(NERV_ERROR.PRECONDITION, msg('error.review.no_approved_version'), {
        kind: 'no_approved_version',
        spec: await this.keyOfSpec(tx, specId),
      });
    }
    return finding;
  }

  /**
   * **저장한 초안의 CR 에 발견을 묶는다**(REQ-API-333). 초안에 CR 이 없으면(0053 전에 만든 초안) 여기서 연다 — 출처는 `spec_drift`.
   * 처분 · 카드는 리뷰 센터의 [CR로 보내기]와 같은 자리(`linkFindingToCrInTx`)를 지난다.
   */
  private async linkDriftFinding(
    tx: Tx,
    emit: Parameters<Parameters<EventService['transact']>[0]>[1],
    input: {
      projectId: string;
      specId: string;
      versionId: string;
      finding: DriftFinding;
      userId: string;
      sessionId: string | null;
      changeSummary: string | null;
    },
  ): Promise<Record<string, unknown>> {
    let cr = (await changeRequestOfVersion(tx, input.projectId, input.versionId)) as {
      id: string;
      key: string;
    } | null;
    if (cr === null) {
      cr = await openChangeRequestInTx(tx, emit, {
        projectId: input.projectId,
        specId: input.specId,
        versionId: input.versionId,
        userId: input.userId,
        sessionId: input.sessionId,
        changeSummary: input.changeSummary,
        origin: 'spec_drift',
      });
    }
    if (cr === null) {
      throw new NervError(NERV_ERROR.PRECONDITION, msg('error.review.no_approved_version'), {
        kind: 'no_approved_version',
        spec: await this.keyOfSpec(tx, input.specId),
      });
    }
    const link = await linkFindingToCrInTx(tx, emit, {
      projectId: input.projectId,
      finding: input.finding,
      changeRequest: { id: cr.id, key: cr.key },
      userId: input.userId,
      sessionId: input.sessionId,
      isAgent: input.sessionId !== null,
      rationale:
        (input.changeSummary ?? '').trim() === ''
          ? text('agent.escalation.drift_rationale', { title: input.finding.title })
          : (input.changeSummary ?? '').trim(),
    });
    return {
      id: input.finding.id,
      linked: link.linked,
      change_request_key: cr.key,
      approval_id: link.approval_id,
    };
  }

  /**
   * EP-SPEC-08 — 키로 지정한 스펙의 초안을 이어쓴다.
   *
   * `draftUpsert` 는 UUID 를 받는다(도구·내부 경로). REST 는 사람이 읽는 키를 쓰므로
   * 여기서 한 번 해소한다 — URL 에 UUID 가 박히면 링크를 사람이 못 읽는다.
   */
  async draftUpsertByKey(input: {
    projectId: string;
    specKey: string;
    bodyMd: string;
    baseHash?: string | undefined;
    changeSummary?: string | undefined;
    takeover?: boolean | undefined;
    /** 크게 줄이는 저장의 확인(REQ-API-270) — MCP 와 같은 이름 `allow_shrink` 로 온다 */
    allowShrink?: boolean | undefined;
    /** 이 저장이 고치는 발견(2026-10-16 · REQ-API-333) — MCP 와 같은 이름 `finding_id` 로 온다 */
    findingId?: string | undefined;
    /**
     * 선언 관계 — **REST 도 이것을 나른다**(2026-09-05 · REQ-API-043).
     *
     * 전표는 처음부터 이 입력을 적었고 서비스도 받고 있었는데, 컨트롤러가 본문에서
     * 읽지 않아 REST 로 보낸 관계는 **성공 응답과 함께 버려졌다.** MCP 만 배선돼
     * 있었으니 D-05("두 표면이 같은 답")가 깨진 자리이기도 하다.
     */
    relations?: readonly { to: string; kind: string; baseHash?: string | undefined }[] | undefined;
    userId: string;
    sessionId?: string | null;
  }): Promise<Record<string, unknown>> {
    const { rows } = await this.db.execute<{ id: string }>(
      sql`SELECT id FROM spec WHERE project_id = ${input.projectId} AND key = ${input.specKey}`,
    );
    const specId = rows[0]?.id;
    if (specId === undefined) {
      throw new NervError(NERV_ERROR.PRECONDITION, msg('error.spec.not_found'), {
        kind: 'not_found',
        spec: input.specKey,
      });
    }
    return this.draftUpsert({
      projectId: input.projectId,
      specId,
      bodyMd: input.bodyMd,
      userId: input.userId,
      ...(input.baseHash == null ? {} : { baseHash: input.baseHash }),
      ...(input.changeSummary == null ? {} : { changeSummary: input.changeSummary }),
      ...(input.takeover === true ? { takeover: true } : {}),
      ...(input.allowShrink === true ? { allowShrink: true } : {}),
      ...(input.relations === undefined ? {} : { relations: input.relations }),
      ...(input.findingId === undefined ? {} : { findingId: input.findingId }),
      ...(input.sessionId == null ? {} : { sessionId: input.sessionId }),
    });
  }

  /**
   * **되돌리기**(2026-10-15 · 사람 결정 · REQ-API-308 · 3.5 §2.4) — 옛 버전의 본문을 바이트 그대로 복사해 **새 초안**을
   * 만든다. EP-SPEC-30 과 `nerv_spec_draft_upsert`(`revert_to_version`)가 이 한 자리를 부른다(D-05).
   *
   * **승인본을 직접 되돌리지 않는다.** 문서 축(D-02)에 승인본에서 뒤로 가는 전이가 없고, 있으면 D-06 게이트를 건너뛴다.
   * 새 초안은 보통 초안과 같이 제출 → 판정 → 결재를 지난다. 손으로도 할 수 있던 일(옛 본문을 읽어 저장)이지만 그 길로는
   * 어느 버전을 되살렸는지가 남지 않았다 — 버전 행(`reverted_to_version_no`)과 제출 · 승인 이벤트가 그것을 남긴다.
   *
   * 규칙 넷.
   * - **열린 초안이 있으면 거절한다**(409 `open_draft_exists` · 그 초안의 번호). 덮어쓰면 남의 작업이 조용히 사라진다 —
   *   그 초안을 마치거나 버릴지는 사람이 정한다. 검토 중인 버전이 있으면 초안 저장과 같은 `in_review_pending` 이다.
   * - **되살릴 수 있는 것은 본문이 확정된 버전이다**(승인됨 · 대체됨 · 폐기됨). 위 둘을 지나면 남은 버전은 모두 그렇다.
   *   지금 최신 버전과 본문이 같으면 되돌릴 것이 없다(409 `revert_no_change`).
   * - **본문이 크게 줄어도 받는다** — 되살리는 것은 사람이 고른 일이라 `allow_shrink` 를 따로 묻지 않고, 그 확인을 버전에
   *   남긴다(사전 검토는 warning). 축소 신호는 그대로라 제출하면 게이트가 최소 T2 로 올린다(REQ-API-273).
   * - `base_hash` 는 지금 최신 버전의 지문이다 — 사람이 본 최신과 되돌릴 때의 최신이 같아야 한다(§1.4g).
   */
  async revertToVersion(input: {
    projectId: string;
    /** 문서 — 키든 UUID 든 받는다(§1.4b) */
    specId: string;
    /** 본문을 되살릴 옛 버전의 번호 */
    versionNo: number;
    baseHash?: string | undefined;
    changeSummary?: string | undefined;
    userId: string;
    sessionId?: string | null;
  }): Promise<Record<string, unknown>> {
    if (!Number.isInteger(input.versionNo) || input.versionNo < 1) {
      throw new NervError(NERV_ERROR.PRECONDITION, msg('error.mcp.invalid_input'), {
        kind: 'invalid_input',
        wrong_type: ['revert_to_version'],
      });
    }
    return this.events.transact(async (tx, emit) => {
      const specId = await this.resolveSpecId(tx, input.projectId, input.specId);
      if (specId === null) {
        throw new NervError(NERV_ERROR.PRECONDITION, msg('error.spec.not_found'), {
          kind: 'not_found',
          spec: input.specId,
        });
      }
      await this.requireLiveSpec(tx, input.projectId, specId);

      // 열린 초안 — 잠그고 읽는다(동시 저장과 같은 자리를 다툰다)
      const draft = await this.currentDraft(tx, specId);
      if (draft !== null) {
        throw new NervError(
          NERV_ERROR.PRECONDITION,
          msg('error.spec.open_draft_exists', { n: Number(draft.version_no) }),
          {
            kind: 'open_draft_exists',
            version_no: Number(draft.version_no),
            spec_version_id: draft.id,
            web_url: await this.webUrl(tx, input.projectId, specId, Number(draft.version_no)),
          },
        );
      }
      await this.assertNoReview(tx, input.projectId, specId);

      const { rows: targets } = await tx.execute<{
        id: string;
        version_no: number;
        status: string;
        body_md: string;
      }>(sql`
        SELECT id, version_no, status::text AS status, body_md
          FROM spec_version WHERE spec_id = ${specId} AND version_no = ${input.versionNo}
      `);
      const target = targets[0];
      if (target === undefined || target.status === 'draft' || target.status === 'in_review') {
        throw new NervError(NERV_ERROR.PRECONDITION, msg('error.spec.version_not_found'), {
          kind: 'not_found',
          field: 'revert_to_version',
          version_no: input.versionNo,
        });
      }
      const { rows: latest } = await tx.execute<{
        id: string;
        version_no: number;
        body_md: string;
      }>(sql`
        SELECT id, version_no, body_md FROM spec_version
         WHERE spec_id = ${specId} AND status <> 'discarded' ORDER BY version_no DESC LIMIT 1
      `);
      const prior = latest[0];
      if (prior === undefined || prior.body_md === target.body_md) {
        throw new NervError(
          NERV_ERROR.PRECONDITION,
          msg('error.spec.revert_no_change', {
            n: input.versionNo,
            latest: Number(prior?.version_no ?? input.versionNo),
          }),
          {
            kind: 'revert_no_change',
            version_no: input.versionNo,
            latest_version_no: Number(prior?.version_no ?? input.versionNo),
          },
        );
      }

      // 비교-교환 — 초안 저장과 같은 기준(읽는 사람이 보는 버전)이다. 열린 초안도 검토 중도 없으니 최신 승인본이다
      const reader = await readerVersion(tx, specId);
      if (reader !== null) {
        const reread = {
          current_hash: reader.content_hash,
          current_version_no: Number(reader.version_no),
          current_status: reader.status,
          reread: {
            tool: 'nerv_spec_get',
            args: { spec_id: await this.keyOfSpec(tx, specId), version: Number(reader.version_no) },
          },
          web_url: await this.webUrl(tx, input.projectId, specId, Number(reader.version_no)),
        };
        if (input.baseHash == null || input.baseHash === '') {
          throw new NervError(NERV_ERROR.PRECONDITION, msg('error.spec.base_hash_required'), {
            kind: 'base_hash_required',
            ...reread,
          });
        }
        if (input.baseHash !== reader.content_hash) {
          throw new NervError(NERV_ERROR.PRECONDITION, msg('error.spec.stale_body'), {
            kind: 'stale_body',
            received: input.baseHash,
            ...reread,
          });
        }
      }

      const body = target.body_md;
      const change = bodyChange(prior.body_md, body);
      // 사람이 고른 되살림이라 축소를 확인한 것으로 남긴다 — 사전 검토는 warning, 게이트의 축소 신호는 그대로다
      const shrunk = change.shrunk.length > 0;
      const hash = createHash('sha256').update(body, 'utf8').digest('hex');
      const leaseExpires = new Date(Date.now() + this.draftLeaseTtlSeconds * 1000);
      // 번호는 버린 초안까지 센다 — 다시 쓰지 않는다
      const { rows: top } = await tx.execute<{ max: number | null }>(
        sql`SELECT max(version_no) AS max FROM spec_version WHERE spec_id = ${specId}`,
      );
      const versionNo = Number(top[0]?.max ?? prior.version_no) + 1;
      const versionId = newId();
      const summary =
        input.changeSummary !== undefined && input.changeSummary.trim() !== ''
          ? input.changeSummary
          : text('spec.revert_summary', { n: input.versionNo });

      await tx.execute(sql`
        INSERT INTO spec_version (id, spec_id, version_no, status, body_md, content_hash,
                                  change_summary_md,
                                  author_user_id, author_session_id, base_version_id,
                                  edit_lease_user_id, edit_lease_session_id, edit_lease_expires_at,
                                  shrink_ack_at, shrink_ack_user_id, reverted_to_version_no)
        VALUES (${versionId}, ${specId}, ${versionNo}, 'draft', ${body},
                decode(${hash}, 'hex'), ${summary},
                ${input.userId}, ${input.sessionId ?? null},
                ${prior.id}, ${input.userId}, ${input.sessionId ?? null},
                ${leaseExpires.toISOString()},
                ${shrunk ? sql`now()` : null},
                ${shrunk ? input.userId : null},
                ${input.versionNo})
      `);

      await emit({
        payload: {
          change_summary: summary,
          reverted_to_version_no: input.versionNo,
          ...(shrunk ? { shrink_allowed: true } : {}),
        },
        type: NERV_EVENT.SPEC_DRAFT_CREATED,
        projectId: input.projectId,
        subjectType: 'spec_version',
        subjectId: versionId,
        subjectKey: await this.keyOfSpec(tx, specId),
        actorUserId: input.userId,
        actorSessionId: input.sessionId ?? null,
        isAgent: input.sessionId != null,
        toState: 'draft',
      });

      // 본문의 링크가 관계의 주인이다 — 옛 본문의 링크로 다시 맞춘다. 선언 관계는 건드리지 않는다
      const relations = await this.syncRelations(tx, input.projectId, specId, body);
      // 되돌리기로 만든 초안도 승인본 위의 새 초안이다 — 변경 요청을 연다(REQ-API-328)
      const changeRequest = await openChangeRequestInTx(tx, emit, {
        projectId: input.projectId,
        specId,
        versionId,
        userId: input.userId,
        sessionId: input.sessionId ?? null,
        changeSummary: summary,
      });
      return {
        spec_id: specId,
        spec_version_id: versionId,
        version_no: versionNo,
        created: true,
        reverted_to_version_no: input.versionNo,
        content_hash: hash,
        delta: specDelta(prior.body_md, body),
        body_change: change,
        relations: { ...relations, declared: null },
        change_request:
          changeRequest === null
            ? null
            : await changeRequestOfVersion(tx, input.projectId, versionId),
        web_url: await this.webUrl(tx, input.projectId, specId, versionNo),
      };
    });
  }

  /**
   * nerv_spec_submit_review · EP-SPEC-10 (A3 — 사람 승인 필요).
   *
   * 제출은 **본문을 동결한다**. 게이트 티어를 산출해 T0·T1 은 자동 통과시키고
   * T2·T3 은 승인 대기로 보낸다(D-06). 자동 통과 경로가 없으면 "버그 하나에 16개 인수 기준"
   * 비판을 그대로 실현하는 도구가 된다(§2.4).
   */
  async submitReview(input: SubmitReviewInput): Promise<SubmitReviewResult> {
    return this.events.transact((tx, emit) => this.submitInTx(tx, emit, input));
  }

  /**
   * 같은 제출을 **남의 트랜잭션 안에서** 한다 — 바로 승인(2026-10-11 · REQ-API-287)이 부르는 자리다.
   *
   * 바로 승인은 "검토 요청 + 내 승인" 이 한 번이어야 한다. 둘을 따로 부르면 그 사이의 실패(자기 승인
   * 판정 · stale · 정족수)가 **아무도 승인하지 않은 검토 중 문서**를 남긴다 — 사람은 승인을 눌렀는데
   * 받은 요청에 카드가 하나 생긴다. 판정은 제출과 한 벌이다: 사전 검토 · 등급 · 슬롯을 여기서 다시
   * 적지 않는다(D-05).
   *
   * `direct` 가 다른 것은 둘뿐이다 — 자동 통과(T0 · T1)여도 **누른 사람을 승인자로 적고**(사람이 승인을
   * 눌렀다는 사실이 참이다), 제출 이벤트에 `direct: true` 를 남긴다. 슬롯의 결정은 결재 쪽이 한다.
   */
  async submitInTx(
    tx: Tx,
    emit: Parameters<Parameters<EventService['transact']>[0]>[1],
    input: SubmitReviewInput & { direct?: { approverUserId: string } },
  ): Promise<SubmitReviewResult> {
    const { rows } = await tx.execute<{
      id: string;
      spec_id: string;
      status: string;
      spec_type: string;
      author_user_id: string;
      reverted_to_version_no: number | null;
    }>(sql`
      SELECT sv.id, sv.spec_id, sv.status::text AS status, s.type::text AS spec_type,
             sv.author_user_id, sv.reverted_to_version_no
        FROM spec_version sv JOIN spec s ON s.id = sv.spec_id
       WHERE sv.id = ${input.specVersionId} AND s.project_id = ${input.projectId}
       FOR UPDATE OF sv
    `);
    const version = rows[0];
    if (version === undefined) {
      throw new NervError(NERV_ERROR.PRECONDITION, msg('error.spec.draft_not_found'), {
        kind: 'not_found',
      });
    }
    await this.requireLiveSpec(tx, input.projectId, version.spec_id);
    if (version.status !== 'draft') {
      throw new NervError(
        NERV_ERROR.PRECONDITION,
        msg('error.spec.not_draft', { status: version.status }),
        {
          kind: 'not_draft',
          status: version.status,
        },
      );
    }

    // **바꾼 것이 없는 변경 요청은 결재를 요청하지 않는다**(2026-10-16 · 사람 결정 · REQ-API-333). 발견을 변경 요청으로 보내면 초안이
    // 승인본의 본문으로 열린다 — 아무도 고치지 않은 채 승인되면 같은 본문의 새 승인본이 생기고, 그 CR 로 보낸 발견은 "스펙을 고쳐
    // 해결" 로 닫힌다. 고친 것이 없는데 고쳤다고 남는다. 받은 요청의 카드도 같은 사실을 보인다
    const { rows: unchanged } = await tx.execute<{ key: string }>(sql`
      SELECT cr.key FROM change_request cr
        JOIN spec_version b ON b.id = cr.base_version_id
        JOIN spec_version d ON d.id = cr.proposed_version_id
       WHERE cr.proposed_version_id = ${version.id} AND d.content_hash = b.content_hash
    `);
    if (unchanged[0] !== undefined) {
      throw new NervError(
        NERV_ERROR.PRECONDITION,
        msg('error.cr.unchanged', { cr: unchanged[0].key }),
        {
          kind: 'cr_unchanged',
          change_request_key: unchanged[0].key,
          web_url: await this.versionWebUrl(tx, input.projectId, version.id),
        },
      );
    }

    // **제출은 작성자 본인 또는 planner·admin 이다**(2026-09-07 · REQ-API-139).
    //
    // 이 문이 없던 동안 아무나 남의 초안을 제출할 수 있었고, 그것이 지시자≠승인자 규칙의
    // 구멍이었다: 남이 제출해 주면 요청자는 그 남이 되고 **작성자는 자기 초안을 승인**할
    // 수 있었다. 세 축 판정(REQ-API-136)이 그 뒷문을 닫았고, 이 문은 앞문을 닫는다.
    if (
      version.author_user_id !== input.userId &&
      !(input.roles ?? []).some((r) => (SPEC_SUBMIT_ROLES as readonly string[]).includes(r))
    ) {
      throw new NervError(NERV_ERROR.FORBIDDEN, msg('error.spec.submit_not_author'), {
        kind: 'not_author',
        author_user_id: version.author_user_id,
        allowed_roles: SPEC_SUBMIT_ROLES,
      });
    }

    // 사전 검토 — block 이 있으면 제출 자체가 막힌다(§1.2 전이 가드).
    // clemvion 의 "쓰기 직전 consistency-check 의무"가 여기로 옮겨 온 것이다.
    const check = await this.checks.check({
      projectId: input.projectId,
      specVersionId: input.specVersionId,
    });
    if (check.verdict === 'block') {
      throw new NervError(NERV_ERROR.PRECONDITION, msg('error.spec.check_blocked'), {
        kind: 'precheck_blocked',
        findings: check.findings.filter((f) => f.severity === 'block'),
      });
    }
    // **직전 버전과 견준 크기를 결재 요청에 남긴다**(2026-10-08 · REQ-API-271 · REQ-WEB-298). 제출 뒤 본문은
    // 동결되므로 지금 잰 값이 결재 때의 값이다. 승인 카드가 등급 근거처럼 이벤트에서 그대로 읽는다 — 용어 사전
    // v4 는 34.7KB 가 484바이트가 된 채 승인됐는데 카드는 버전 번호와 변경 요약만 보여 줬다
    const bodyChangePayload = check.body_change === null ? {} : { body_change: check.body_change };

    const { gate, audit } = await this.assessGate(
      tx,
      input.projectId,
      version.spec_id,
      version.spec_type,
      input.specVersionId,
      input.sessionId ?? null,
    );

    // 제출 = 본문 동결. 트리거가 이후 UPDATE 를 막는다(4.3 §2.13)
    await tx.execute(sql`
      UPDATE spec_version
         SET status = 'in_review', submitted_at = now(),
             edit_lease_user_id = NULL, edit_lease_session_id = NULL, edit_lease_expires_at = NULL
       WHERE id = ${input.specVersionId}
    `);
    await emit({
      type: NERV_EVENT.SPEC_SUBMITTED,
      projectId: input.projectId,
      subjectType: 'spec_version',
      subjectId: input.specVersionId,
      subjectKey: await this.keyOfVersion(tx, input.specVersionId),
      actorUserId: input.userId,
      actorSessionId: input.sessionId ?? null,
      isAgent: input.sessionId != null,
      fromState: 'draft',
      toState: 'in_review',
      // 티어와 **그 근거**(축별 점수 · 발동한 신호 — 2026-09-26 · REQ-API-188) · 적용 정책 지문과 축 산출 입력(2026-10-15 ·
      // REQ-API-303) — 판정은 여기서 한 번이고 승인은 이 판정을 그대로 기록한다
      payload: {
        ...gateEventPayload(gate, audit),
        ...bodyChangePayload,
        // 검토 요청과 승인이 한 번이었다는 사실 — 감사가 바로 승인을 셀 수 있어야 한다(REQ-API-287)
        ...(input.direct === undefined ? {} : { direct: true }),
        // 되돌리기로 만든 버전이면 되살린 옛 버전(2026-10-15 · REQ-API-308) — 롤백 신호를 계산할 재료다
        ...revertedPayload(version.reverted_to_version_no),
      },
    });
    // 그 초안을 감싼 변경 요청도 검토 중이 된다 — 위험도는 이 판정의 티어다(2026-10-16 · 사람 결정 D1 · REQ-API-328)
    await changeRequestSubmittedInTx(tx, emit, {
      projectId: input.projectId,
      versionId: input.specVersionId,
      tier: gate.tier,
      actor: { userId: input.userId, sessionId: input.sessionId ?? null },
    });

    if (gate.autoPass) {
      // T0·T1 — 승인 없이 approved. T1 은 24시간 이의제기 창이 열린다
      await this.approveInTx(tx, emit, {
        projectId: input.projectId,
        specVersionId: input.specVersionId,
        specId: version.spec_id,
        // 바로 승인이면 누른 사람이 승인자다 — 등급이 사람을 요구하지 않았어도 사람이 승인을 눌렀다
        approverUserId: input.direct?.approverUserId ?? null,
        // 사람이 승인한 것은 아니지만 **누가 제출했는지는 안다**(REQ-API-128)
        actor: {
          userId: input.userId,
          sessionId: input.sessionId ?? null,
          isAgent: input.sessionId != null,
        },
        gate: {
          tier: gate.tier,
          autoPass: gate.autoPass,
          policyFingerprint: audit.policyFingerprint,
        },
      });
      return {
        status: 'approved',
        gate,
        approval_id: null,
        web_url: await this.webUrl(tx, input.projectId, version.spec_id),
      };
    }

    // T2·T3 — 승인 대기. 필요 수만큼 **슬롯**을 세우고, 남아 있는 대기 슬롯은 재사용한다(§2.5)
    const cards = await this.ensurePendingApproval(tx, {
      projectId: input.projectId,
      specVersionId: input.specVersionId,
      specType: version.spec_type,
      requestedByUserId: input.userId,
      requestedBySessionId: input.sessionId ?? null,
      requiredApprovers: gate.requiredApprovers,
    });
    const approvalId = cards.approvalId;
    // **슬롯마다 낸다**(2026-09-07). 알림 수신자는 그 결재 행의 지정·직군으로 정해지므로
    // (`notification.service#approvalTargets`) 첫 슬롯만 이벤트를 내면 둘째 자리의 직군은
    // 자기 카드가 생긴 것을 모른다 — 그 사람이 누르지 않으면 문서는 확정되지 않는다.
    for (const slot of cards.created.length > 0 ? cards.created : [{ id: approvalId, role: null }])
      await emit({
        type: NERV_EVENT.APPROVAL_REQUESTED,
        projectId: input.projectId,
        subjectType: 'approval',
        subjectId: slot.id,
        actorUserId: input.userId,
        actorSessionId: input.sessionId ?? null,
        isAgent: input.sessionId != null,
        payload: {
          // 카드가 티어 곁에 근거를 그린다(§6.4 · REQ-API-188) — 배지만으로는 왜 사람이
          // 불렸는지 모른다
          ...gateEventPayload(gate, audit),
          ...bodyChangePayload,
          required_approvers: cards.slots,
          // 게이트가 요구한 수와 실제 슬롯이 다르면 그 사실을 남긴다 — 조용한 완화는
          // 게이트가 있다고 믿는 사람에게 없는 게이트를 주는 것과 같다
          ...(cards.relaxed ? { quorum_relaxed: true, quorum_wanted: gate.requiredApprovers } : {}),
          ...(cards.slots > 1 && cards.roleSlot === null && SPEC_APPROVER_ROLES[version.spec_type]
            ? { role_slot_fallback: SPEC_APPROVER_ROLES[version.spec_type] }
            : {}),
          ...(slot.role === null ? {} : { role_slot: slot.role }),
        },
      });

    // **기다리는 세션은 기다린다고 말한다**(2026-09-07 · REQ-API-134 · FR-11).
    //
    // `awaiting_input` 을 세우는 자리는 질문 하나뿐이었다. 그래서 T2·T3 제출을 올린
    // 에이전트 세션은 사람의 결재를 기다리는 동안 S5 에 **`active`** 로 보였다 — 화면은
    // 일하고 있는 세션과 사람을 기다리는 세션을 구별하지 못했고, 그 구별이 P7 이 세우려던
    // 것이다. 결정이 나면 `decide()` 가 되돌린다.
    if (input.sessionId != null) {
      await tx.execute(sql`
        UPDATE agent_session SET state = 'awaiting_input'
         WHERE id = ${input.sessionId} AND state IN ('pending', 'active')
      `);
    }

    // T2·T3 은 받은 요청이 다음 목적지다 — 문서가 아니라 결정할 곳으로 보낸다. **그 카드로**
    // 보낸다(2026-09-24 · REQ-API-177) — 맨 `/inbox` 는 첫 카드에 서서, 사람은 방금 에이전트가
    // 말한 요청을 목록에서 다시 찾아야 했다
    return {
      status: 'in_review',
      gate,
      approval_id: approvalId,
      web_url: this.inboxUrl(approvalId),
    };
  }

  /**
   * 받은편지함의 결정이 부르는 자리 — **남의 트랜잭션 안에서** 같은 전이를 한다.
   *
   * 공개 `approve()`/`reject()` 는 스스로 트랜잭션을 연다. 결재 결정과 문서 전이는
   * **한 트랜잭션이어야** 하므로(둘로 나누면 그 사이의 실패가 "결재는 됐는데 문서는
   * 안 움직인" 상태를 만든다 — 실측된 그 자리다) 트랜잭션을 받는 버전을 따로 연다.
   *
   * `assertDifferentApprover` 는 여기서 부르지 않는다: 지시자≠승인자 판정은 결재 쪽이
   * 이미 했고(완화 둘 포함), 두 곳에서 판정하면 규칙이 두 벌이 된다.
   */
  async approveInTxForApproval(
    tx: Tx,
    emit: Parameters<Parameters<EventService['transact']>[0]>[1],
    input: {
      projectId: string;
      specVersionId: string;
      approverUserId: string;
      /**
       * 에이전트 세션에서 사람이 대답으로 승인했으면 그 세션(2026-10-11 · REQ-API-291) — 승인한 사람은
       * 여전히 그 사람이고, 이벤트가 어느 세션을 거쳤는지 남긴다
       */
      viaSessionId?: string | null;
    },
  ): Promise<void> {
    const { rows } = await tx.execute<{ spec_id: string; status: string; spec_type: string }>(sql`
      SELECT sv.spec_id, sv.status::text AS status, s.type::text AS spec_type
        FROM spec_version sv JOIN spec s ON s.id = sv.spec_id
       WHERE sv.id = ${input.specVersionId} AND s.project_id = ${input.projectId}
       FOR UPDATE OF sv
    `);
    const version = rows[0];
    // **이미 옮겨진 것은 오류가 아니다.** 결재는 남기고 전이만 건너뛴다 — 예전 데이터가
    // 손으로 복구된 경우가 그 자리다.
    if (version === undefined || version.status !== 'in_review') return;

    await this.approveInTx(tx, emit, {
      projectId: input.projectId,
      specVersionId: input.specVersionId,
      specId: version.spec_id,
      approverUserId: input.approverUserId,
      actor: {
        userId: input.approverUserId,
        sessionId: input.viaSessionId ?? null,
        isAgent: input.viaSessionId != null,
      },
      // 제출 때의 판정을 옮겨 적는다 — 다시 계산하지 않는다(슬롯과 기록이 어긋나지 않게)
      gate: await this.submittedGate(tx, {
        projectId: input.projectId,
        specId: version.spec_id,
        specType: version.spec_type,
        specVersionId: input.specVersionId,
      }),
    });
  }

  /**
   * **검토 중인 버전을 초안으로 되돌린다** — 거절 · 코멘트 · 만료가 이 한 전이를 쓴다(D-02: 가변 구간은 초안 하나뿐).
   * `submitted_at` 을 비우는 것이 라운드 경계다 — 다시 제출하면 그 시각보다 앞선 승인은 정족수에 들지 않는다
   * (REQ-API-140). 옮겼으면 참이다(이미 옮겨졌으면 거짓 — 오류가 아니다).
   */
  private async reviewToDraft(
    tx: Tx,
    emit: Parameters<Parameters<EventService['transact']>[0]>[1],
    input: {
      projectId: string;
      specVersionId: string;
      cause: 'rejected' | 'comment' | 'expired';
      actorUserId: string | null;
    },
  ): Promise<boolean> {
    const { rows } = await tx.execute<{ id: string }>(sql`
      UPDATE spec_version sv SET status = 'draft', submitted_at = NULL
        FROM spec s
       WHERE sv.spec_id = s.id AND sv.id = ${input.specVersionId}
         AND s.project_id = ${input.projectId} AND sv.status = 'in_review'
      RETURNING sv.id
    `);
    if (rows.length === 0) return false;
    // 변경 요청은 닫히지 않고 다시 열림이다 — 결재의 거절은 "고쳐서 다시 내라" 다(2026-10-16 · 사람 결정 D1)
    await changeRequestReturnedInTx(tx, emit, {
      projectId: input.projectId,
      versionId: input.specVersionId,
      cause: input.cause,
      actorUserId: input.actorUserId,
    });
    return true;
  }

  /**
   * **결재 만료**(2026-10-15 · 사람 결정 · REQ-API-304) — 7일 동안 결정되지 않은 검토를 초안으로 되돌린다. 거절과
   * 같은 전이 · 같은 라운드 규칙이고, 사실은 결재 서비스가 ★`approval.expired` 로 남긴다(문서 축 이벤트를 따로 내지
   * 않는다 — 한 사건에 이름이 둘이면 셀 때 둘로 센다).
   */
  async expireInTxForApproval(
    tx: Tx,
    emit: Parameters<Parameters<EventService['transact']>[0]>[1],
    input: { projectId: string; specVersionId: string },
  ): Promise<boolean> {
    return this.reviewToDraft(tx, emit, { ...input, cause: 'expired', actorUserId: null });
  }

  /** 같은 이유로 여는 거절 버전 — in_review → draft */
  async rejectInTxForApproval(
    tx: Tx,
    emit: Parameters<Parameters<EventService['transact']>[0]>[1],
    input: {
      projectId: string;
      specVersionId: string;
      reviewerUserId: string;
      comment: string;
      /** `comment` 결정도 문서를 draft 로 되돌린다 — 뜻만 다르다(3.5 §2.5) */
      asComment?: boolean;
    },
  ): Promise<void> {
    if (
      !(await this.reviewToDraft(tx, emit, {
        projectId: input.projectId,
        specVersionId: input.specVersionId,
        cause: input.asComment === true ? 'comment' : 'rejected',
        actorUserId: input.reviewerUserId,
      }))
    ) {
      return;
    }
    await emit({
      type: input.asComment === true ? NERV_EVENT.SPEC_COMMENT_ADDED : NERV_EVENT.SPEC_REJECTED,
      projectId: input.projectId,
      subjectType: 'spec_version',
      subjectId: input.specVersionId,
      subjectKey: await this.keyOfVersion(tx, input.specVersionId),
      actorUserId: input.reviewerUserId,
      fromState: 'in_review',
      toState: 'draft',
      payload: { comment: input.comment },
    });
  }

  /**
   * nerv_spec_check · EP-SPEC-09 — 사전 검토 6검사기.
   * 제출 게이트이면서 **셀프서비스**다: 초안 저장 후·제출 전 아무 때나 부를 수 있다(§2.1).
   */
  check(input: { projectId: string; specVersionId: string }): Promise<CheckResult> {
    return this.checks.check(input);
  }

  /**
   * EP-SPEC-15 — 메타 편집(제목·부모 이동·정렬·owner_role). E09-S08.
   *
   * **이동은 버전·관계·코멘트를 하나도 건드리지 않는다**(FR-01). 트리 위치는 표시 축이고
   * 내용의 정체성은 spec_id 에 있다 — 그 둘을 섞으면 문서를 옮길 때마다 이력이 끊긴다.
   * 자기 자신·자기 하위로의 이동은 트리를 사이클로 만들므로 409 다.
   */
  async updateMeta(input: {
    /** 사람 전용 게이트의 축 — 판정은 표면이 아니라 여기다(D-05 · REQ-API-111) */
    actor: Actor;
    projectId: string;
    specKey: string;
    title?: string | null;
    parentKey?: string | null;
    /** 부모를 루트로 올리는 명시적 의사 표시 — parentKey 미지정(undefined)과 구분한다 */
    detachParent?: boolean;
    sortKey?: string | null;
    ownerRole?: string | null;
    userId: string;
    /** 세션에서 사람이 확정한 제목을 전한 세션 — `renameForSession` 만 넘긴다(REQ-API-364) */
    viaSessionId?: string | null;
    /** 사람이 본 제목 — 그 사이 바뀌었으면 바꾸지 않는다 */
    seenTitle?: string | null;
  }): Promise<Record<string, unknown>> {
    const viaSessionId = input.viaSessionId ?? null;
    if (viaSessionId === null) {
      await this.assertHumanForSpec(input.actor, input.projectId, input.specKey);
    }
    return this.events.transact(async (tx, emit) => {
      // 본 제목과 견주는 동안 다른 변경이 끼어들지 않게 행을 잠그고 읽는다
      if (input.seenTitle != null) {
        await tx.execute(
          sql`SELECT id FROM spec WHERE project_id = ${input.projectId} AND key = ${input.specKey} FOR UPDATE`,
        );
      }
      const spec = await this.requireSpec(tx, input.projectId, input.specKey);

      if (input.seenTitle != null && input.seenTitle !== spec.title) {
        throw new NervError(NERV_ERROR.PRECONDITION, msg('error.spec.title_changed'), {
          kind: 'stale_title',
          seen: input.seenTitle,
          current: spec.title,
        });
      }

      const changed: string[] = [];
      if (input.title != null && input.title !== spec.title) {
        await tx.execute(sql`UPDATE spec SET title = ${input.title} WHERE id = ${spec.id}`);
        changed.push('title');
      }
      if (input.sortKey != null) {
        await tx.execute(sql`UPDATE spec SET sort_key = ${input.sortKey} WHERE id = ${spec.id}`);
        changed.push('sort_key');
      }
      if (input.ownerRole != null) {
        await tx.execute(
          // **타입 이름이 틀려 있었다.** `membership_role` 은 존재하지 않는 타입이라(실물은
          // `member_role`) 이 경로는 **100% 500** 이었고, 같은 요청의 다른 필드까지 롤백시켰다
          // (라이브 실측 2026-09-03 — 그래서 실데이터의 스펙 158개 전부 owner_role 이 NULL 이다).
          sql`UPDATE spec SET owner_role = ${assertVocab([input.ownerRole], memberRole.enumValues, 'owner_role')[0]}::member_role WHERE id = ${spec.id}`,
        );
        changed.push('owner_role');
      }

      // 부모를 바꾸면 **새 형제의 맨 뒤**에 둔다(REQ-API-266) — 옛 정렬 키를 들고 가면 새 형제 사이 아무
      // 데나 끼어든다. 정렬 키를 함께 주면 그것을 쓴다. 트리를 바꾸는 쓰기는 프로젝트마다 한 줄로 선다 —
      // 엇갈린 두 이동이 서로의 사이클 검사를 지나 고리를 만들지 않게(EP-SPEC-25 와 같은 잠금)
      if (input.detachParent === true || input.parentKey != null)
        await this.lockTree(tx, input.projectId);
      if (input.detachParent === true) {
        await tx.execute(sql`UPDATE spec SET parent_id = NULL WHERE id = ${spec.id}`);
        if (input.sortKey == null) {
          const next = await this.nextSortKey(tx, input.projectId, null, spec.id);
          await tx.execute(sql`UPDATE spec SET sort_key = ${next} WHERE id = ${spec.id}`);
        }
        changed.push('parent_id');
      } else if (input.parentKey != null) {
        const parent = await this.requireSpec(tx, input.projectId, input.parentKey);
        await this.requireLiveParent(tx, parent.id);
        if (await this.isDescendant(tx, spec.id, parent.id)) {
          throw new NervError(NERV_ERROR.PRECONDITION, msg('error.spec.cycle'), {
            kind: 'tree_cycle',
            spec: input.specKey,
            parent: input.parentKey,
          });
        }
        await tx.execute(sql`UPDATE spec SET parent_id = ${parent.id} WHERE id = ${spec.id}`);
        if (input.sortKey == null) {
          const next = await this.nextSortKey(tx, input.projectId, parent.id, spec.id);
          await tx.execute(sql`UPDATE spec SET sort_key = ${next} WHERE id = ${spec.id}`);
        }
        changed.push('parent_id');
      }

      if (changed.length === 0) {
        throw new NervError(NERV_ERROR.PRECONDITION, msg('error.spec.no_changes'), {
          kind: 'no_fields',
        });
      }

      await emit({
        type: NERV_EVENT.SPEC_META_UPDATED,
        projectId: input.projectId,
        subjectType: 'spec',
        subjectId: spec.id,
        subjectKey: await this.keyOfSpec(tx, spec.id),
        actorUserId: input.userId,
        actorSessionId: viaSessionId,
        isAgent: viaSessionId !== null,
        payload: {
          fields: changed,
          // 제목은 버전에 남지 않는다 — 세션이 바꾼 것은 앞뒤를 감사에 남긴다(REQ-API-364)
          ...(viaSessionId === null
            ? {}
            : { via: 'agent_session', title: { from: spec.title, to: input.title } }),
        },
      });

      return { spec_id: spec.id, key: input.specKey, changed };
    });
  }

  /**
   * `nerv_spec_rename` — **세션에서 사람이 확정한 제목으로 바꾼다**(2026-12-24 사람 결정 · REQ-API-364).
   *
   * 메타 편집(EP-SPEC-15)의 제목 하나만 연다. 부모 · 정렬 · 담당 역할은 그대로 사람 전용이다. 보관한 문서는
   * 고치지 않는다(REQ-API-257).
   */
  async renameForSession(input: {
    projectId: string;
    specRef: string;
    title: string;
    seenTitle: string;
    userId: string;
    sessionId: string;
  }): Promise<Record<string, unknown>> {
    const title = input.title.trim();
    if (title === '' || /[\r\n]/.test(title)) {
      throw new NervError(NERV_ERROR.PRECONDITION, msg('error.mcp.invalid_input'), {
        kind: 'invalid_input',
        field: 'title',
        reason: title === '' ? 'required' : 'single_line',
      });
    }
    const ref = entityRef(input.specRef);
    const { rows } = await this.db.execute<{ id: string; key: string; archived_at: unknown }>(sql`
      SELECT id, key, archived_at FROM spec
       WHERE project_id = ${input.projectId}
         AND ${ref.id !== null ? sql`id = ${ref.id}` : sql`key = ${ref.key ?? ''}`}
    `);
    const spec = rows[0];
    if (spec === undefined) {
      throw new NervError(NERV_ERROR.PRECONDITION, msg('error.spec.not_found'), {
        kind: 'not_found',
      });
    }
    const webUrl = await this.webUrl(this.db, input.projectId, spec.id);
    if (spec.archived_at != null) {
      throw new NervError(NERV_ERROR.PRECONDITION, msg('error.spec.archived', { key: spec.key }), {
        kind: 'spec_archived',
        spec: spec.key,
        web_url: webUrl,
      });
    }
    await this.updateMeta({
      actor: { userId: input.userId, isAgent: true },
      projectId: input.projectId,
      specKey: spec.key,
      userId: input.userId,
      title,
      seenTitle: input.seenTitle,
      viaSessionId: input.sessionId,
    });
    return {
      spec_id: spec.id,
      key: spec.key,
      title,
      previous_title: input.seenTitle,
      web_url: webUrl,
    };
  }

  /**
   * EP-SPEC-25 — **트리 정리**(2026-10-04 · 사람 결정 M1 · M2 · REQ-API-265). 한 부모 아래 자식의 최종 순서를
   * 정한다: 지금 자식 중 `keys` 에 없는 것(지금 순서)을 앞에, `keys`(준 순서)를 뒤에 둔다. 형제 전부를 주면
   * 순서 바꾸기, 다른 부모의 문서를 주면 그 아래 맨 뒤로 옮기기다 — 둘이 한 규칙이라 경계가 하나다.
   *
   * **정렬 키는 형제 묶음 전체를 다시 매긴다**(M2) — `0000010` · `0000020` … 숫자만 쓴다. 한 형제 묶음 안에
   * 빈 값 · `1` · `0000007` 이 섞여 있어 두 값의 사이값을 고르는 방식은 자주 실패하고, 숫자만 쓰면 임포터의
   * 키와 섞여도 정렬이 맞는다. 바뀐 문서만 쓰고, 이벤트도 바뀐 문서마다 같은 `batch_id` 로 낸다.
   *
   * 프로젝트마다 한 줄로 선다(advisory lock) — 엇갈린 두 이동이 서로의 사이클 검사를 지나 고리를 만들지 않게.
   * 사이클은 **모든 이동이 끝난 상태**로 본다: 같은 부모 아래로 옮기므로, 그 부모가 옮기는 문서의 하위면 고리다.
   */
  async arrange(input: {
    /** 사람 전용 게이트의 축 — 문서 정보 · 보관 · 복구와 같다(REQ-API-111) */
    actor: Actor;
    projectId: string;
    userId: string;
    parentKey: string | null;
    keys: readonly string[];
  }): Promise<Record<string, unknown>> {
    if (input.actor.isAgent) {
      const { rows } = await this.db.execute<{ slug: string }>(
        sql`SELECT slug FROM project WHERE id = ${input.projectId}`,
      );
      const base = process.env['NERV_WEB_URL'];
      const path = `/p/${rows[0]?.slug ?? ''}/specs`;
      assertHuman(
        input.actor,
        'spec_meta',
        base === undefined || base === '' ? path : `${base.replace(/\/$/, '')}${path}`,
      );
    }
    const keys = [...new Set(input.keys)];
    return this.events.transact(async (tx, emit) => {
      await this.lockTree(tx, input.projectId);

      let parentId: string | null = null;
      if (input.parentKey !== null) {
        const parent = await this.requireSpec(tx, input.projectId, input.parentKey);
        await this.requireLiveParent(tx, parent.id);
        parentId = parent.id;
      }

      const { rows: found } = await tx.execute<{
        id: string;
        key: string;
        parent_id: string | null;
        sort_key: string;
        archived_at: unknown;
      }>(sql`
        SELECT id, key, parent_id, sort_key, archived_at FROM spec
         WHERE project_id = ${input.projectId} AND key = ANY(${sqlArray(keys, 'text')})
      `);
      const byKey = new Map(found.map((r) => [r.key, r]));
      const missing = keys.filter((k) => !byKey.has(k));
      if (missing.length > 0) {
        throw new NervError(NERV_ERROR.PRECONDITION, msg('error.spec.not_found'), {
          kind: 'not_found',
          missing,
        });
      }
      // 보관한 문서는 목록에 없다 — 옮기거나 순서를 매길 자리가 없다(복구가 먼저다)
      const shelved = found.find((r) => r.archived_at != null);
      if (shelved !== undefined) {
        throw new NervError(
          NERV_ERROR.PRECONDITION,
          msg('error.spec.archived', { key: shelved.key }),
          {
            kind: 'spec_archived',
            spec: shelved.key,
          },
        );
      }
      if (parentId !== null) {
        for (const key of keys) {
          const node = byKey.get(key)!;
          if (await this.isDescendant(tx, node.id, parentId)) {
            throw new NervError(NERV_ERROR.PRECONDITION, msg('error.spec.cycle'), {
              kind: 'tree_cycle',
              spec: key,
              parent: input.parentKey,
            });
          }
        }
      }

      const { rows: siblings } = await tx.execute<{
        id: string;
        key: string;
        parent_id: string | null;
        sort_key: string;
      }>(sql`
        SELECT id, key, parent_id, sort_key FROM spec
         WHERE project_id = ${input.projectId} AND parent_id IS NOT DISTINCT FROM ${parentId}
           AND archived_at IS NULL
         ORDER BY sort_key, key
      `);
      const moving = new Set(keys);
      const final = [
        ...siblings.filter((n) => !moving.has(n.key)),
        ...keys.map((k) => byKey.get(k)!),
      ];

      const batchId = newId();
      const changed: string[] = [];
      for (const [index, node] of final.entries()) {
        const sortKey = String((index + 1) * SORT_KEY_STEP).padStart(SORT_KEY_WIDTH, '0');
        const fields = [
          ...(node.parent_id !== parentId ? ['parent_id'] : []),
          ...(node.sort_key !== sortKey ? ['sort_key'] : []),
        ];
        if (fields.length === 0) continue;
        await tx.execute(
          sql`UPDATE spec SET parent_id = ${parentId}, sort_key = ${sortKey} WHERE id = ${node.id}`,
        );
        changed.push(node.key);
        await emit({
          type: NERV_EVENT.SPEC_META_UPDATED,
          projectId: input.projectId,
          subjectType: 'spec',
          subjectId: node.id,
          subjectKey: node.key,
          actorUserId: input.userId,
          isAgent: false,
          payload: { fields, batch_id: batchId },
        });
      }
      return {
        parent_key: input.parentKey,
        order: final.map((n) => n.key),
        changed,
        batch_id: batchId,
      };
    });
  }

  /** 트리를 바꾸는 쓰기는 프로젝트마다 한 줄로 선다 — 트랜잭션이 끝나면 풀린다 */
  private async lockTree(tx: Tx, projectId: string): Promise<void> {
    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(hashtextextended(${`spec-tree:${projectId}`}, 0))`,
    );
  }

  /**
   * 형제의 맨 뒤에 올 정렬 키(REQ-API-266) — 숫자로만 된 형제 키 중 가장 큰 것 다음이다. 일곱 자리면
   * 10 을 더하고, 아니면(임포터의 `1` 같은 값) 그 뒤에 한 자리를 붙인다 — 숫자 문자열은 앞이 같으면
   * 짧은 쪽이 앞이라 어느 정렬 규칙에서도 그 뒤에 온다. 숫자 키가 없으면 첫 자리(`0000010`)다.
   */
  private async nextSortKey(
    tx: Tx,
    projectId: string,
    parentId: string | null,
    except?: string,
  ): Promise<string> {
    const { rows } = await tx.execute<{ max: string | null }>(sql`
      SELECT max(sort_key) FILTER (WHERE sort_key ~ '^[0-9]+$') AS max FROM spec
       WHERE project_id = ${projectId} AND parent_id IS NOT DISTINCT FROM ${parentId}
         AND id IS DISTINCT FROM ${except ?? null}::uuid
    `);
    const max = rows[0]?.max ?? null;
    if (max === null) return String(SORT_KEY_STEP).padStart(SORT_KEY_WIDTH, '0');
    const next = Number(max) + SORT_KEY_STEP;
    if (max.length === SORT_KEY_WIDTH && String(next).length <= SORT_KEY_WIDTH) {
      return String(next).padStart(SORT_KEY_WIDTH, '0');
    }
    return `${max}5`;
  }

  /**
   * EP-SPEC-16 — 아카이브. **삭제가 아니다**: 링크·이력은 그대로 남고 기본 조회에서만 빠진다.
   *
   * **하위까지 한 번에 보관한다**(2026-10-04 · 사람 결정 R2 · R3 · REQ-API-263). 예전에는 살아 있는 하위가
   * 있으면 막아서, 깊은 가지 하나를 치우려면 맨 아래부터 한 편씩 보관해야 했다. 부모만 감추면 자식이 고아가
   * 되는 것은 그대로라, 부모만 보관하는 길은 없다 — 하위가 있으면 `descendants: true` 를 받아야 가지째
   * 보관하고, 없이 오면 지금처럼 막고 **무엇이 함께 보관될지**(`descendants`)를 알려 준다. 화면은 그 목록을
   * 확인 창에 보이고 다시 부른다. 상한은 두지 않는다(R3) — 되돌릴 수 있고, 한 트랜잭션에 수백 행은 가볍다.
   *
   * 이미 보관된 가지는 건너뛴다 — 그 아래는 이미 보관돼 있고, 그 묶음은 따로 복구된다(R1).
   * 막는 것은 하나다: 가지 안 어느 문서든 그것을 근거로 한 작업에 활성 클레임이 걸려 있으면(누군가 지금 그
   * 문서를 근거로 일하고 있다). 보관한 문서들은 같은 `archive_batch_id` 를 갖고, 이벤트도 문서마다 내되
   * 같은 `batch_id` 를 담는다 — 감사 기록에서 한 동작으로 센다.
   */
  async archive(input: {
    /** 사람 전용 게이트의 축 — 판정은 표면이 아니라 여기다(D-05 · REQ-API-111) */
    actor: Actor;
    projectId: string;
    specKey: string;
    userId: string;
    /** 살아 있는 하위까지 함께 보관한다 — 화면이 목록을 보인 뒤에 보낸다 */
    descendants?: boolean;
  }): Promise<Record<string, unknown>> {
    await this.assertHumanForSpec(input.actor, input.projectId, input.specKey);
    return this.events.transact(async (tx, emit) => {
      const spec = await this.requireSpec(tx, input.projectId, input.specKey);
      // **이미 보관된 문서는 그대로 둔다**(2026-10-04 · REQ-API-256). 다시 쓰면 처음 보관한 시각이
      // 지금으로 덮이고 같은 이벤트가 한 번 더 나간다 — 멱등 재호출은 바뀐 것이 없다고 답한다
      if (spec.archived_at != null) {
        return { spec_id: spec.id, key: input.specKey, archived: true, unchanged: true };
      }

      // 가지 — 이 문서와 살아 있는 하위. 보관된 노드에서 멈춘다(그 아래는 이미 보관돼 있다)
      const { rows: branch } = await tx.execute<{
        id: string;
        key: string;
        parent_id: string | null;
      }>(sql`
        WITH RECURSIVE down AS (
          SELECT id, key, parent_id, 0 AS depth FROM spec WHERE id = ${spec.id}
          UNION
          SELECT c.id, c.key, c.parent_id, down.depth + 1
            FROM spec c JOIN down ON c.parent_id = down.id
           WHERE c.archived_at IS NULL
        )
        SELECT id, key, parent_id FROM down ORDER BY depth, key
      `);
      const descendantKeys = branch.filter((n) => n.id !== spec.id).map((n) => n.key);
      if (descendantKeys.length > 0 && input.descendants !== true) {
        throw new NervError(NERV_ERROR.PRECONDITION, msg('error.spec.archive_blocked'), {
          kind: 'archive_blocked',
          // 바로 아래 문서 — 예전 응답과 같은 모양이다(정리할 문서로 가는 길)
          blockers: branch
            .filter((n) => n.parent_id === spec.id)
            .map((n) => ({ kind: 'child_spec', key: n.key })),
          // 함께 보관될 문서 전부 — `descendants: true` 로 다시 부르면 이것이 같이 보관된다
          descendants: descendantKeys,
        });
      }
      const ids = sqlArray(
        branch.map((n) => n.id),
        'uuid',
      );

      // 작업은 기준 버전으로도, 요구사항으로도 문서를 가리킨다(임포트 레거시는 요구사항만 있다)
      const basisTasks = sql`
        SELECT t.id, t.key, t.status, t.archived_at FROM task t
         WHERE t.source_spec_version_id IN (SELECT id FROM spec_version WHERE spec_id = ANY(${ids}))
            OR t.source_requirement_id IN (SELECT id FROM requirement WHERE spec_id = ANY(${ids}))
      `;
      const { rows: claimed } = await tx.execute<{ key: string }>(sql`
        SELECT DISTINCT b.key FROM (${basisTasks}) b
          JOIN claim c ON c.task_id = b.id AND c.released_at IS NULL
         ORDER BY b.key
      `);
      if (claimed.length > 0) {
        throw new NervError(NERV_ERROR.PRECONDITION, msg('error.spec.archive_blocked'), {
          kind: 'archive_blocked',
          blockers: claimed.map((t) => ({ kind: 'active_claim', key: t.key })),
        });
      }

      // **끝나지 않은 작업은 그대로 두고 알린다**(REQ-API-255). 보관하면 작업 큐에서 빠지고 새 클레임도
      // 막히므로, 남은 작업은 사람이 보드에서 정리한다 — 무엇이 남았는지 모르면 정리할 수 없다
      const { rows: open } = await tx.execute<{ key: string }>(sql`
        SELECT DISTINCT b.key FROM (${basisTasks}) b
         -- 보관한 작업은 이미 정리됐다(REQ-API-286)
         WHERE b.status <> 'done' AND b.archived_at IS NULL ORDER BY b.key
      `);

      const batchId = newId();
      // 동시에 들어온 다른 보관이 먼저 보관한 행은 건너뛴다 — 그 행의 묶음과 시각을 덮지 않는다
      const { rows: archived } = await tx.execute<{ id: string; key: string }>(sql`
        UPDATE spec SET archived_at = now(), archive_batch_id = ${batchId}
         WHERE id = ANY(${ids}) AND archived_at IS NULL
        RETURNING id, key
      `);
      const order = new Map(branch.map((n, i) => [n.id, i]));
      archived.sort((a, b) => (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0));
      for (const row of archived) {
        await emit({
          type: NERV_EVENT.SPEC_ARCHIVED,
          projectId: input.projectId,
          subjectType: 'spec',
          subjectId: row.id,
          subjectKey: row.key,
          actorUserId: input.userId,
          isAgent: false,
          payload: { batch_id: batchId },
        });
      }
      return {
        spec_id: spec.id,
        key: input.specKey,
        archived: true,
        batch_id: batchId,
        archived_keys: archived.map((r) => r.key),
        open_tasks: open.map((t) => t.key),
      };
    });
  }

  /**
   * EP-SPEC-17 — 복원. **함께 보관한 하위도 함께 되살린다**(2026-10-04 · 사람 결정 R1 · REQ-API-264) — 같은
   * `archive_batch_id` 의 하위만이다. 그 전에 따로 보관한 하위는 다른 묶음이라 그대로 남는다. 묶음이 없는
   * 옛 보관(열이 생기기 전)은 그 문서 하나만 되살린다.
   *
   * 부모가 보관돼 있으면 거부한다(복원해도 보이지 않는다). 그때 **먼저 복구할 문서**는 바로 위가 아니라
   * 보관된 조상 사슬의 **가장 위**다(`restore_first`) — 바로 위를 복구하려 해도 그 위에서 다시 막힌다.
   */
  async restore(input: {
    /** 사람 전용 게이트의 축 — 판정은 표면이 아니라 여기다(D-05 · REQ-API-111) */
    actor: Actor;
    projectId: string;
    specKey: string;
    userId: string;
  }): Promise<Record<string, unknown>> {
    await this.assertHumanForSpec(input.actor, input.projectId, input.specKey);
    return this.events.transact(async (tx, emit) => {
      const spec = await this.requireSpec(tx, input.projectId, input.specKey);
      // 보관과 같은 규칙이다 — 보관되지 않은 문서의 복구는 바뀐 것이 없다(REQ-API-256)
      if (spec.archived_at == null) {
        return { spec_id: spec.id, key: input.specKey, archived: false, unchanged: true };
      }
      if (spec.parent_id !== null) {
        // 보관된 조상의 사슬 — 살아 있는 조상을 만나면 멈춘다
        const { rows: up } = await tx.execute<{ key: string; archived_at: unknown }>(sql`
          WITH RECURSIVE up AS (
            SELECT id, key, parent_id, archived_at, 1 AS depth FROM spec WHERE id = ${spec.parent_id}
            UNION
            SELECT p.id, p.key, p.parent_id, p.archived_at, up.depth + 1
              FROM spec p JOIN up ON p.id = up.parent_id
             WHERE up.archived_at IS NOT NULL
          )
          SELECT key, archived_at FROM up ORDER BY depth
        `);
        if (up[0]?.archived_at != null) {
          const chain = up.filter((a) => a.archived_at != null);
          throw new NervError(NERV_ERROR.PRECONDITION, msg('error.spec.parent_archived'), {
            kind: 'parent_archived',
            parent: up[0].key,
            restore_first: chain.at(-1)?.key ?? up[0].key,
          });
        }
      }

      const { rows: batchRows } = await tx.execute<{ archive_batch_id: string | null }>(
        sql`SELECT archive_batch_id FROM spec WHERE id = ${spec.id}`,
      );
      const batchId = batchRows[0]?.archive_batch_id ?? null;
      // 함께 보관한 가지 — 같은 묶음인 하위만 따라 내려간다
      const { rows: branch } = await tx.execute<{ id: string }>(
        batchId === null
          ? sql`SELECT ${spec.id}::uuid AS id`
          : sql`
            WITH RECURSIVE down AS (
              SELECT id, key, 0 AS depth FROM spec WHERE id = ${spec.id}
              UNION
              SELECT c.id, c.key, down.depth + 1
                FROM spec c JOIN down ON c.parent_id = down.id
               WHERE c.archived_at IS NOT NULL AND c.archive_batch_id = ${batchId}
            )
            -- 같은 깊이는 키 순이다 — 보관(위)과 같은 순서. 깊이만 두면 형제의 순서가 실행마다 달랐다
            SELECT id FROM down ORDER BY depth, key`,
      );
      const order = new Map(branch.map((n, i) => [n.id, i]));
      const { rows: restored } = await tx.execute<{ id: string; key: string }>(sql`
        UPDATE spec SET archived_at = NULL, archive_batch_id = NULL
         WHERE id = ANY(${sqlArray(
           branch.map((n) => n.id),
           'uuid',
         )}) AND archived_at IS NOT NULL
        RETURNING id, key
      `);
      restored.sort((a, b) => (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0));
      for (const row of restored) {
        await emit({
          type: NERV_EVENT.SPEC_RESTORED,
          projectId: input.projectId,
          subjectType: 'spec',
          subjectId: row.id,
          subjectKey: row.key,
          actorUserId: input.userId,
          isAgent: false,
          ...(batchId === null ? {} : { payload: { batch_id: batchId } }),
        });
      }
      return {
        spec_id: spec.id,
        key: input.specKey,
        archived: false,
        restored_keys: restored.map((r) => r.key),
      };
    });
  }

  /** EP-SPEC-04 — 버전 목록. 불변 스냅샷의 목록이므로 캐시해도 안전하다. */
  async versions(input: {
    projectId: string;
    specKey: string;
  }): Promise<Record<string, unknown>[]> {
    const { rows } = await this.db.execute<Record<string, unknown>>(sql`
      SELECT sv.id, sv.version_no, sv.status::text AS status, sv.change_summary_md, sv.updated_at,
             sv.author_user_id, sv.approved_by_user_id, sv.submitted_at, sv.approved_at,
             sv.created_at,
             -- 되돌리기로 만든 버전이면 되살린 옛 버전(2026-10-15 · REQ-API-308) — 목록이 "v3 되돌림" 을 보인다
             sv.reverted_to_version_no,
             -- 이 버전을 감싼 변경 요청(2026-10-16 · REQ-API-332) — 버린 초안이 어느 제안이었는지 목록이 보인다
             cr.key AS change_request_key, cr.status::text AS change_request_status
        FROM spec_version sv JOIN spec s ON s.id = sv.spec_id
   LEFT JOIN change_request cr ON cr.proposed_version_id = sv.id
       -- 키든 UUID 든 받는다(§1.4b) — \`nerv_spec_get\` 의 \`include: ["versions"]\` 가 이것을 부른다
       WHERE s.project_id = ${input.projectId} AND ${specMatch(input.specKey)}
       ORDER BY sv.version_no DESC
    `);
    return rows;
  }

  /**
   * EP-SPEC-06 — 버전 간 델타.
   *
   * **요구사항 델타가 본문 diff 보다 앞에 온다.** 사람이 리뷰에서 실제로 묻는 것은
   * "문구가 어떻게 바뀌었나"가 아니라 "약속이 늘었나 줄었나 달라졌나"이기 때문이다.
   * requirement_version 이 그 답을 이미 들고 있으므로 계산이 아니라 조회다.
   */
  async diff(input: {
    projectId: string;
    specKey: string;
    fromVersionNo?: number | null;
    toVersionNo?: number | null;
  }): Promise<Record<string, unknown>> {
    const versions = await this.versions(input);
    if (versions.length === 0) {
      throw new NervError(NERV_ERROR.PRECONDITION, msg('error.spec.not_found'), {
        kind: 'not_found',
        spec: input.specKey,
      });
    }
    // 기본 양 끝은 버린 초안을 건너뛴다(2026-10-16) — 번호를 주면 그 버전이다
    const live = versions.filter((v) => v['status'] !== 'discarded');
    const pick = (
      no: number | null | undefined,
      fallbackIndex: number,
    ): Record<string, unknown> => {
      const found =
        no == null
          ? (live[fallbackIndex] ?? versions[fallbackIndex])
          : versions.find((v) => v['version_no'] === no);
      if (found === undefined) {
        throw new NervError(NERV_ERROR.PRECONDITION, msg('error.spec.version_missing'), {
          kind: 'not_found',
          version: no,
        });
      }
      return found;
    };
    const to = pick(input.toVersionNo, 0);
    const from = pick(input.fromVersionNo, Math.min(1, Math.max(live.length, 1) - 1));

    const { rows: requirements } = await this.db.execute<Record<string, unknown>>(sql`
      WITH from_v AS (
        SELECT requirement_id, statement_md FROM requirement_version
         WHERE spec_version_id = ${from['id'] as string}
      ), to_v AS (
        SELECT requirement_id, statement_md, change_kind::text AS change_kind
          FROM requirement_version WHERE spec_version_id = ${to['id'] as string}
      )
      SELECT r.ref,
             coalesce(t.statement_md, f.statement_md) AS statement_md,
             CASE
               WHEN f.requirement_id IS NULL AND t.requirement_id IS NOT NULL THEN 'added'
               WHEN t.requirement_id IS NULL AND f.requirement_id IS NOT NULL THEN 'removed'
               WHEN f.statement_md IS DISTINCT FROM t.statement_md THEN 'modified'
               ELSE 'unchanged'
             END AS delta
        FROM requirement r
   LEFT JOIN from_v f ON f.requirement_id = r.id
   LEFT JOIN to_v t ON t.requirement_id = r.id
       WHERE (f.requirement_id IS NOT NULL OR t.requirement_id IS NOT NULL)
       ORDER BY r.ref
    `);

    const { rows: bodies } = await this.db.execute<{ id: string; body_md: string }>(sql`
      SELECT id, body_md FROM spec_version
       WHERE id IN (${from['id'] as string}, ${to['id'] as string})
    `);
    const bodyOf = (id: string): string => bodies.find((b) => b.id === id)?.body_md ?? '';

    return {
      from: { version_no: from['version_no'], status: from['status'] },
      to: { version_no: to['version_no'], status: to['status'] },
      // **행이 없으면 본문에서 읽는다**(2026-09-01 — 사람 요청으로 화면을 붙이며 드러났다).
      //
      // `requirement_version` 을 채우는 것은 **임포터뿐**이다. 에이전트가 쓴 스펙에는 그
      // 행이 없어서, 조회로만 만든 이 델타는 언제나 빈 배열이었다 — 리뷰가 실제로 묻는
      // 축(약속이 늘었나 줄었나)이 그 문서들에서 통째로 죽어 있었다는 뜻이다.
      // 저장 응답의 델타(`specDelta`)가 이미 같은 규칙으로 본문을 읽으므로 그것을 쓴다.
      requirements:
        requirements.length > 0
          ? requirements
          : requirementDeltaFromBody(bodyOf(from['id'] as string), bodyOf(to['id'] as string)),
      body_diff: lineDiff(bodyOf(from['id'] as string), bodyOf(to['id'] as string)),
    };
  }

  /**
   * EP-COV-01 — 커버리지. **문서 안의 ✅ 가 아니라 관계 그래프 집계다**(spec-workflow §5.5).
   *
   * 마지막 두 줄이 이 질의의 존재 이유다:
   *   증적 결손 = implemented 라고 선언됐지만 Evidence 가 없는 요구사항
   *   빈 약속   = 아무 Task 도 책임지지 않는 미구현 요구사항 (clemvion R-5 의 자동 검출)
   * clemvion 은 이것을 NLP 휴리스틱으로 근사해야 했다. 관계가 있으면 휴리스틱이 필요 없다.
   */
  async coverage(input: {
    projectId: string;
    specKey?: string | null;
  }): Promise<Record<string, unknown>> {
    const specFilter = input.specKey == null ? sql`` : sql` AND s.key = ${input.specKey}`;
    // **영역**(2026-10-11 · REQ-API-297) — 스펙마다 가장 가까운 `area` 타입 조상(자기 자신이 area 면 자기)이다. 트리를
    // 위로 따라가다 area 를 만나면 멈춘다. 깊이는 조상 조회와 같은 상한(`ANCESTOR_DEPTH_LIMIT`)으로 자른다 — 고리가 있어도 끝난다
    const { rows } = await this.db.execute<Record<string, unknown>>(sql`
      WITH RECURSIVE up AS (
        SELECT s.id AS spec_id, s.id AS node_id, s.parent_id, s.type::text AS type, 0 AS depth
          FROM spec s WHERE s.project_id = ${input.projectId}
        UNION ALL
        SELECT up.spec_id, p.id, p.parent_id, p.type::text, up.depth + 1
          FROM up JOIN spec p ON p.id = up.parent_id
         WHERE up.type <> 'area' AND up.depth < ${ANCESTOR_DEPTH_LIMIT}
      ),
      area_of AS (
        SELECT DISTINCT ON (spec_id) spec_id, node_id AS area_id
          FROM up WHERE type = 'area' ORDER BY spec_id, depth
      )
      SELECT s.id AS spec_id, s.key, s.title,
             area.key AS area_key, area.title AS area_title,
             count(r.id)::int AS total,
             count(*) FILTER (WHERE r.impl_status IN ('implemented', 'verified'))::int AS implemented,
             count(*) FILTER (WHERE r.impl_status = 'verified')::int AS verified,
             count(*) FILTER (WHERE r.impl_status = 'in_progress')::int AS in_progress,
             -- **파생과 같은 술어로 센다**(2026-09-07 · REQ-API-141). 여기만 요구사항에 직접
             -- 붙은 증적을 봐서, 정상 경로(증적은 Task 에 붙는다)로 끝낸 요구사항을
             -- 대시보드가 "증적 결손" 으로 찍었다 — 파생은 implemented 라고 말하는 동안.
             -- 요구사항 행의 표시(EP-REQ-01)도 같은 술어다(2026-10-15 · REQ-API-313)
             count(*) FILTER (WHERE ${evidenceMissingSql()})::int AS evidence_missing,
             -- 보관한 작업만 남은 요구사항도 빈 약속이다(REQ-API-286)
             count(*) FILTER (WHERE ${emptyPromiseSql()})::int AS empty_promises,
             -- **다시 검증 필요**(2026-09-26 · REQ-API-190) — 서명은 있는데 모두 지금 문장보다 앞선다
             count(*) FILTER (WHERE ${reverifyRequiredSql()})::int AS reverify_required,
             -- **임포트 값으로 남은 요구사항**(2026-10-15 · 사람 결정 · REQ-API-312 · 성공 기준 2-8) — 작업이 없어 파생하지
             -- 않은 값이다. 판정은 값을 쓴 쪽이 이미 했다(impl_status_source) — 여기서는 셀 뿐이다
             count(*) FILTER (WHERE r.impl_status_source = 'import')::int AS imported_values
        FROM spec s
   LEFT JOIN area_of ON area_of.spec_id = s.id
   LEFT JOIN spec area ON area.id = area_of.area_id
   LEFT JOIN requirement r ON r.spec_id = s.id AND r.removed_in_version_id IS NULL
       WHERE s.project_id = ${input.projectId} AND s.archived_at IS NULL${specFilter}
       GROUP BY s.id, s.key, s.title, area.key, area.title
       ORDER BY s.key
    `);

    // 스펙 행 · 영역 · 전체가 **같은 지표**를 든다 — 이름 목록이 하나라야 셋이 갈라지지 않는다
    const METRICS = [
      'total',
      'implemented',
      'verified',
      'in_progress',
      'evidence_missing',
      'empty_promises',
      'reverify_required',
      'imported_values',
    ] as const;
    type CoverageTotals = Record<(typeof METRICS)[number], number>;
    const zero = (): CoverageTotals =>
      Object.fromEntries(METRICS.map((m) => [m, 0])) as CoverageTotals;
    const add = (acc: CoverageTotals, row: Record<string, unknown>): CoverageTotals => {
      for (const m of METRICS) acc[m] += Number(row[m] ?? 0);
      return acc;
    };
    const totals = rows.reduce<CoverageTotals>(add, zero());

    // **영역별 분해**(2026-10-11 · REQ-API-297) — 같은 여섯 지표를 영역마다 더한다. 요구사항이 없는 영역은 빼고(빈
    // 줄은 읽을 것이 없다), 영역에 들지 않은 스펙은 `area_key: null` 한 줄로 모아 맨 뒤에 둔다
    const byArea = new Map<
      string,
      CoverageTotals & { area_key: string | null; area_title: string | null }
    >();
    for (const row of rows) {
      const key = typeof row['area_key'] === 'string' ? row['area_key'] : null;
      const id = key ?? '';
      const acc = byArea.get(id) ?? {
        area_key: key,
        area_title: typeof row['area_title'] === 'string' ? row['area_title'] : null,
        ...zero(),
      };
      add(acc, row);
      byArea.set(id, acc);
    }
    const areas = [...byArea.values()]
      .filter((a) => a.total > 0)
      .sort((a, b) =>
        a.area_key === null ? 1 : b.area_key === null ? -1 : a.area_key.localeCompare(b.area_key),
      );

    return {
      totals: {
        ...totals,
        unimplemented: totals.total - totals.implemented - totals.in_progress,
        impl_ratio: totals.total === 0 ? null : totals.implemented / totals.total,
        verified_ratio: totals.total === 0 ? null : totals.verified / totals.total,
        // **성공 기준 2-8 은 두 수다**(2026-10-15 · 사람 결정 · REQ-API-312) — 관계에서 파생한 요구사항의 비율과 임포트 값으로
        // 남은 요구사항의 수(`imported_values`). 둘을 함께 줘야 비율만 보고 "100% 가 아니다" 를 결함으로 읽지 않는다
        derived_ratio:
          totals.total === 0 ? null : (totals.total - totals.imported_values) / totals.total,
      },
      areas,
      specs: rows,
    };
  }

  /**
   * EP-REQ-04 — **다음 요구사항 ID 는 서버가 발급한다**(2026-09-07 · REQ-API-145).
   *
   * [3.1 비전](../../../../docs/03-proposal/vision.md)이 "서버가 발급한 고정 ID" 를 적어 두었는데
   * 발급하는 자리가 없었다. 사람과 에이전트가 각자 다음 번호를 세면 같은 번호가 둘 나오고
   * (그때는 `requirement-shape` 가 중복으로 막는다), 막힌 쪽은 다시 세어야 한다.
   *
   * 접두는 부르는 쪽이 정한다(보통 스펙 키의 가운데 토막) — 서버는 그 접두의 최대 번호에
   * 1을 더한다. **예약하지 않는다**: 이 값은 제안이고, 실제 소유는 승인된 본문이 정한다.
   *
   * **열린 초안의 줄도 센다**(2026-10-15 · REQ-API-145 개정). 요구사항 행은 승인 때 생기므로 행만 세던 동안에는
   * 동시에 쓰는 초안 둘(검토 중 포함)이 같은 번호를 받았다. 초안 본문은 요구사항 추출기(`requirementsOf` — 승인이
   * 행을 만들 때 쓰는 그 함수)로 읽는다. 인용만 한 번호는 세지 않는다 — 정의한 줄만 번호를 차지한다.
   */
  async nextRequirementRef(input: {
    projectId: string;
    prefix: string;
  }): Promise<{ ref: string; prefix: string }> {
    const prefix = input.prefix.trim().toUpperCase();
    if (!REQUIREMENT_PREFIX.test(prefix)) {
      throw new NervError(NERV_ERROR.PRECONDITION, msg('error.mcp.invalid_input'), {
        kind: 'invalid_input',
        field: 'prefix',
        value: input.prefix,
      });
    }
    const head = `REQ-${prefix}-`;
    const { rows } = await this.db.execute<{ max: number | null }>(sql`
      SELECT max(substring(ref from '[0-9]+$')::int) AS max
        FROM requirement
       WHERE project_id = ${input.projectId} AND ref LIKE ${`${head}%`}
    `);
    const { rows: open } = await this.db.execute<{ body_md: string }>(sql`
      SELECT sv.body_md
        FROM spec_version sv JOIN spec s ON s.id = sv.spec_id
       WHERE s.project_id = ${input.projectId} AND sv.status IN ('draft', 'in_review')
         AND strpos(sv.body_md, ${head}) > 0
    `);
    let max = Number(rows[0]?.max ?? 0);
    for (const { body_md } of open) {
      for (const ref of requirementsOf(body_md).keys()) {
        const tail = ref.startsWith(head) ? ref.slice(head.length) : '';
        if (/^\d+$/.test(tail)) max = Math.max(max, Number(tail));
      }
    }
    const next = max + 1;
    return { ref: `REQ-${prefix}-${String(next).padStart(3, '0')}`, prefix };
  }

  /** EP-REQ-01 */
  async requirements(input: {
    projectId: string;
    specKey?: string | null;
    implStatus?: string | null;
    /** 다시 검증이 필요한 것만(2026-09-26 · REQ-API-190) */
    reverifyRequired?: boolean;
  }): Promise<Record<string, unknown>[]> {
    const specFilter = input.specKey == null ? sql`` : sql` AND s.key = ${input.specKey}`;
    const statusFilter =
      input.implStatus == null
        ? sql``
        : // 어휘 밖의 값은 400 이다 — 그대로 캐스팅하면 오타가 500 이 된다(§1.4j)
          sql` AND r.impl_status = ${assertVocab([input.implStatus], implStatus.enumValues, 'impl_status')[0]}::impl_status`;
    const reverifyFilter =
      input.reverifyRequired === true ? sql` AND ${reverifyRequiredSql()}` : sql``;
    const { rows } = await this.db.execute<Record<string, unknown>>(sql`
      SELECT r.id, r.ref, r.statement_md, r.priority::text AS priority,
             r.impl_status::text AS impl_status, r.verified_at, r.statement_changed_at,
             -- **그 값을 누가 정했나**(2026-10-15 · 사람 결정 · REQ-API-312) — import 면 작업이 없어 파생하지 않은 임포트 값이다
             r.impl_status_source::text AS impl_status_source,
             -- **커버리지가 센 것과 같은 술어**(2026-10-15 · REQ-API-313) — 드릴다운이 수를 눌러 연 목록을 화면이 다시 판정하지
             -- 않게 행마다 준다. 검증 증적은 지금 문장에 서명된 test 증적이 있는가다(verified 의 첫째 조건)
             ${evidenceMissingSql()} AS evidence_missing,
             ${emptyPromiseSql()} AS empty_promise,
             ${verifiedEvidenceSql()} AS verification_evidence,
             s.key AS spec_key, s.title AS spec_title,
             -- **다시 검증 필요**(2026-09-26 · REQ-API-190) — 상태가 아니라 표시다. 앞선 서명의
             -- locator 를 함께 실어, qa·admin 이 "영향 없음 확인" 으로 같은 테스트에 다시 서명한다
             ${reverifyRequiredSql()} AS reverify_required,
             CASE WHEN ${reverifyRequiredSql()} THEN (
               SELECT e.locator FROM evidence e
                WHERE (e.requirement_id = r.id
                       OR e.task_id IN (SELECT t3.id FROM task t3
                                         WHERE t3.source_requirement_id = r.id AND t3.archived_at IS NULL))
                  AND e.kind = 'test' AND e.verified_by IS NOT NULL AND NOT e.stale
                ORDER BY e.created_at DESC LIMIT 1)
             END AS reverify_locator,
             (SELECT count(*) FROM task t
               WHERE t.source_requirement_id = r.id AND t.archived_at IS NULL)::int AS task_count,
             -- 파생과 같은 술어다(REQ-API-141) — 요구사항에 직접 붙은 것과 파생 Task 의 것
             (SELECT count(*) FROM evidence e
               WHERE e.requirement_id = r.id
                  OR e.task_id IN (SELECT t2.id FROM task t2
                                    WHERE t2.source_requirement_id = r.id AND t2.archived_at IS NULL)
             )::int AS evidence_count
        FROM requirement r JOIN spec s ON s.id = r.spec_id
       WHERE r.project_id = ${input.projectId}
         AND r.removed_in_version_id IS NULL${specFilter}${statusFilter}${reverifyFilter}
       ORDER BY r.ref
    `);
    return rows;
  }

  /**
   * EP-REQ-02 — 버전 이력 + 파생 Task + Evidence + 발견 + 최근 리뷰 라운드.
   *
   * **드릴다운의 끝이다**(2026-10-15 · REQ-API-313 · FR-13). 커버리지 화면이 요구사항을 펼치면 그 약속을 지키는 일(작업) ·
   * 보일 것(증적) · 그것을 본 눈(발견 · 리뷰)을 한 번에 보여야 한다. 발견은 `finding.requirement_id` 로 그 요구사항을
   * 가리키는 것 전부(열린 것과 처분된 것)이고, 리뷰는 그 요구사항의 작업이 받은 라운드와 그 발견이 나온 라운드 가운데 최근
   * 다섯이다. 검증 작업을 만들 기준(문서의 최신 승인본)도 함께 준다 — 승인되지 않은 버전에서는 일을 파생하지 않는다(D-02).
   */
  async requirement(input: { projectId: string; ref: string }): Promise<Record<string, unknown>> {
    const { rows } = await this.db.execute<Record<string, unknown>>(sql`
      SELECT r.id, r.ref, r.statement_md, r.acceptance_md, r.priority::text AS priority,
             r.impl_status::text AS impl_status, r.verified_at, r.statement_changed_at,
             r.impl_status_source::text AS impl_status_source,
             ${reverifyRequiredSql()} AS reverify_required,
             ${evidenceMissingSql()} AS evidence_missing,
             ${emptyPromiseSql()} AS empty_promise,
             ${verifiedEvidenceSql()} AS verification_evidence,
             s.key AS spec_key, s.title AS spec_title,
             (SELECT json_build_object('id', a.id, 'version_no', a.version_no)
                FROM spec_version a
               WHERE a.spec_id = s.id AND a.status = 'approved'
               ORDER BY a.version_no DESC LIMIT 1) AS approved_version
        FROM requirement r JOIN spec s ON s.id = r.spec_id
       WHERE r.project_id = ${input.projectId} AND r.ref = ${input.ref}
         AND r.removed_in_version_id IS NULL
    `);
    const requirement = rows[0];
    if (requirement === undefined) {
      throw new NervError(NERV_ERROR.PRECONDITION, msg('error.requirement.not_found'), {
        kind: 'not_found',
        ref: input.ref,
      });
    }
    const id = requirement['id'] as string;
    const { rows: history } = await this.db.execute<Record<string, unknown>>(sql`
      SELECT rv.spec_version_id, sv.version_no, rv.change_kind::text AS change_kind,
             rv.statement_md, rv.created_at
        FROM requirement_version rv JOIN spec_version sv ON sv.id = rv.spec_version_id
       WHERE rv.requirement_id = ${id} ORDER BY sv.version_no
    `);
    const { rows: tasks } = await this.db.execute<Record<string, unknown>>(sql`
      SELECT id, key, title, status::text AS status, archived_at::text AS archived_at
        FROM task WHERE source_requirement_id = ${id}
    `);
    // 목록의 증적 수와 **같은 범위**다(2026-09-26) — 요구사항에 직접 붙은 것과 파생 Task 의 것.
    // 상세만 앞의 것을 봐서, 목록이 "증적 3" 이라 말한 요구사항을 열면 1건이 보였다
    const { rows: evidence } = await this.db.execute<Record<string, unknown>>(sql`
      SELECT e.id, e.kind::text AS kind, e.locator, e.note, e.source::text AS source, e.created_at,
             e.task_id, (e.verified_by IS NOT NULL) AS signed, e.stale,
             -- 다른 저장소에 선 증적의 링크는 이 값으로 만든다(REQ-API-157) — 작업 상세와 같은 칸이다
             e.repo
        FROM evidence e
       WHERE e.requirement_id = ${id}
          -- 목록의 증적 수와 같은 범위다 — 보관한 작업의 증적은 빠진다(REQ-API-286)
          OR e.task_id IN (SELECT t.id FROM task t
                            WHERE t.source_requirement_id = ${id} AND t.archived_at IS NULL)
       ORDER BY e.created_at
    `);
    // **그 요구사항을 가리키는 발견**(2026-10-15 · REQ-API-313) — 열린 것이 먼저고, 무거운 것이 먼저다. 처분된 것도 준다:
    // "이 약속을 누가 봤고 무엇을 지적했나" 는 처분된 뒤에도 근거다
    const { rows: findings } = await this.db.execute<Record<string, unknown>>(sql`
      SELECT f.id, f.title, f.severity::text AS severity, f.status::text AS status,
             f.category, f.area::text AS area, f.file_path, f.line_start,
             f.occurrence_count, f.created_at, f.last_session_id
        FROM finding f
       WHERE f.project_id = ${input.projectId} AND f.requirement_id = ${id}
       ORDER BY (f.status = 'open') DESC,
                CASE f.severity WHEN 'critical' THEN 0 WHEN 'warning' THEN 1 ELSE 2 END,
                f.created_at DESC
    `);
    // **최근 리뷰 라운드**(2026-10-15 · REQ-API-313) — 그 요구사항의 작업(보관하지 않은 것)이 받은 라운드와 그 요구사항의 발견이
    // 나온 라운드. 라운드마다 발견 수와 열린 critical 수(그 라운드에 나온 발견 가운데 지금 열린 것)를 함께 준다
    const { rows: reviews } = await this.db.execute<Record<string, unknown>>(sql`
      SELECT rs.id, rs.branch, rs.head_sha, rs.round_no, rs.kind::text AS kind,
             rs.state::text AS state, rs.risk::text AS risk, rs.started_at, rs.completed_at,
             (SELECT count(*) FROM finding_occurrence o WHERE o.review_session_id = rs.id)::int
               AS finding_count,
             (SELECT count(*) FROM finding_occurrence o JOIN finding f2 ON f2.id = o.finding_id
               WHERE o.review_session_id = rs.id AND f2.status = 'open'
                 AND f2.severity = 'critical')::int AS open_critical
        FROM review_session rs
       WHERE rs.project_id = ${input.projectId}
         AND (rs.task_id IN (SELECT t.id FROM task t
                              WHERE t.source_requirement_id = ${id} AND t.archived_at IS NULL)
              OR rs.id IN (SELECT o.review_session_id FROM finding_occurrence o
                             JOIN finding f ON f.id = o.finding_id
                            WHERE f.requirement_id = ${id}))
       ORDER BY rs.started_at DESC
       LIMIT 5
    `);
    return { ...requirement, history, tasks, evidence, findings, reviews };
  }

  /**
   * EP-REQ-03 — 증적 등록. CI 가 PAT 로 부르는 경로이기도 하다.
   *
   * **증적 하나로는 아무것도 올라가지 않는다.** 구현 축은 파생값이고(D-03), `implemented` 는
   * "파생 Task 전부 `done` **그리고** 증적 1건 이상" 둘을 함께 요구한다 — 증적은 그 판단의
   * 재료이지 판단 자체가 아니다. 그래서 여기서는 **다시 파생할 뿐**이고, 조건이 아직 안 찼으면
   * 값은 그대로다(2026-09-05 — 파생 경로가 생기기 전까지 이 주석은 "올리지 않는다" 였다).
   */
  async addEvidence(input: {
    projectId: string;
    ref: string;
    kind: string;
    locator: string;
    repo?: string | null;
    /** 이 증적이 무엇을 보여 주는가(2026-09-28 · REQ-API-229) */
    note?: string | null;
    userId: string;
    sessionId?: string | null;
    /**
     * **검증은 역할이 있는 사람이 한다**(2026-09-07 · REQ-API-143). `kind=test` 증적을
     * qa·admin 이 올리면 그 자리에서 검증 서명이 붙고, 그 뒤 파생이 `verified` 를 판정한다 —
     * 그 길이 없어 QA 페르소나의 유일한 판정에 도달할 방법이 없었다.
     */
    roles?: readonly string[];
  }): Promise<Record<string, unknown>> {
    const requirement = await this.requirement({ projectId: input.projectId, ref: input.ref });
    // **모르는 값은 거절이지 500 이 아니다**(REQ-API-074 · 2026-09-05). REST 는 `kind` 를
    // 그대로 넘겼고 여기서 `::evidence_kind` 로 캐스팅돼, 오타 하나가 22P02 로 죽었다 —
    // `db-error.ts` 가 다루는 SQLSTATE 목록에 22P02 는 없다(진짜 500 으로 나간다).
    const kind = assertVocab([input.kind], evidenceKind.enumValues, 'kind')[0];
    const note = normalizeEvidenceNote(input.note);
    if (!note.ok) {
      throw new NervError(
        NERV_ERROR.PRECONDITION,
        msg('error.evidence.note_too_long', { max: EVIDENCE_NOTE_MAX }),
        { kind: 'invalid_input', field: 'note', reason: note.reason, max: EVIDENCE_NOTE_MAX },
      );
    }
    const evidenceId = newId();
    // **전표가 발생 이벤트를 적으면 그것이 계약이다**(REQ-API-115). EP-REQ-03 은 처음부터
    // ★`evidence.added` 를 적었는데 이 경로는 INSERT 만 하고 이벤트를 내지 않았다 —
    // 같은 이름을 내는 곳은 GitHub 웹훅 하나였다. 증적이 실시간으로 화면에 닿지 않았고
    // 감사 축(FR-16)에도 남지 않았다.
    return this.events.transact(async (tx, emit) => {
      // 검증 서명 — `test` 증적을 qa·admin 이 올린 경우에만. 에이전트 세션이 올린 것은
      // 서명이 아니다(자기 산출물을 자기가 검증했다고 말하는 것과 같다).
      const verifies =
        kind === 'test' &&
        input.sessionId == null &&
        (input.roles ?? []).some((r) => (EVIDENCE_SIGNER_ROLES as readonly string[]).includes(r));
      await tx.execute(sql`
        INSERT INTO evidence (id, project_id, requirement_id, kind, locator, repo, note, source,
                              verified_by, verified_at)
        VALUES (${evidenceId}, ${input.projectId}, ${requirement['id'] as string},
                ${kind}::evidence_kind, ${input.locator}, ${input.repo ?? null}, ${note.value},
                ${input.sessionId == null ? 'human' : 'agent'}::evidence_source,
                ${verifies ? input.userId : null}, ${verifies ? sql`now()` : sql`NULL`})
      `);
      // 조건이 다 찼으면 여기서 `implemented` 가 된다 — 안 찼으면 값은 그대로다
      await recomputeImplStatus(tx, requirement['id'] as string);
      await emit({
        type: NERV_EVENT.EVIDENCE_ADDED,
        projectId: input.projectId,
        subjectType: 'requirement',
        subjectId: requirement['id'] as string,
        actorUserId: input.userId,
        isAgent: input.sessionId != null,
        payload: { ref: input.ref, kind, locator: input.locator, repo: input.repo ?? null },
      });
      return {
        evidence_id: evidenceId,
        ref: input.ref,
        kind: input.kind,
        locator: input.locator,
        // 검증 서명이 붙었는지 부른 쪽이 안다 — 붙지 않았으면 왜인지 사람이 판단한다
        verified: verifies,
      };
    });
  }

  /**
   * EP-MIR-01 — md 미러. **DB 가 진실이고 md 는 그 표현이다**(D-09).
   *
   * 이 표면이 있는 이유는 에이전트·CI·사람이 "그냥 문서를 읽고 싶을 때" REST 봉투를 벗기지
   * 않아도 되게 하기 위해서다. frontmatter 에 고정 ID·제목·타입·버전·상태·요구사항 ref·
   * `basis_superseded` 를 넣어(승인자는 넣지 않는다 — 2026-09-07 정정), 파일로
   * 저장해도 출처를 잃지 않게 한다.
   *
   * **트리의 자리와 본문 지문도 넣는다**(2026-09-28 · REQ-API-245) — `parent` · `ancestors`(맨 위부터 부모까지) ·
   * `area`(가장 가까운 area 조상 — 자기 자신은 세지 않는다) · `content_hash`(본문 해시 · REST 의 그 값). 미러를
   * 받는 쪽이 문서 한 번의 GET 으로 영역 폴더와 버전을 정하게 하려는 것이다. 앞의 일곱 키는 이름 · 순서 · 뜻이
   * 그대로이고 새 키는 뒤에 붙는다. 값은 모두 YAML 이 그대로 읽는 모양이다(`mirror-frontmatter.ts`).
   */
  async mirrorMarkdown(input: {
    projectId: string;
    specKey: string;
    versionNo?: number | null;
    basis?: string | null;
    task?: string | null;
  }): Promise<string> {
    return (await this.mirrorDocument(input)).markdown;
  }

  /**
   * 미러 본문과 HTTP 헤더의 재료 — `updated_at` 은 읽은 버전이 마지막으로 바뀐 때다(REQ-API-246).
   *
   * **어느 버전을 읽을지는 문서 조회와 같은 판정이다**(2026-09-28 · clemvion 요청 N4 · REQ-API-249) — `task` 를 주면
   * `nerv_spec_get(task)` 와 같은 버전을 고르고, 무엇으로 읽었는지를 `read_as` 로 준다. 선택자는 하나만 받는다.
   */
  async mirrorDocument(input: {
    projectId: string;
    specKey: string;
    versionNo?: number | null;
    basis?: string | null;
    /** 기준선 이름 — 그 세트가 이 문서에 고정한 버전(2026-10-07 · REQ-API-269) */
    baseline?: string | null;
    task?: string | null;
  }): Promise<{
    markdown: string;
    updatedAt: Date | null;
    readAs: SpecReadAs;
    task: string | null;
    /** 내보내기(EP-MIR-03)의 목록 · 폴더 재료 — frontmatter 에 쓴 값과 같다 */
    meta: {
      key: string;
      type: string;
      version: number | null;
      status: string | null;
      contentHash: string | null;
      area: string | null;
      body: string;
    };
  }> {
    const spec = await this.get(input);
    const requirements = (spec['requirements'] ?? []) as Record<string, unknown>[];
    const ancestors = await this.ancestorsOf(String(spec['spec_id']));
    const area = [...ancestors].reverse().find((a) => a.type === 'area')?.key ?? null;
    const text = (v: unknown): string | null => (v == null ? null : String(v));
    const frontmatter = renderFrontmatter([
      ['id', String(spec['key'])],
      ['title', String(spec['title'])],
      ['type', String(spec['type'])],
      ['version', typeof spec['version_no'] === 'number' ? spec['version_no'] : null],
      ['status', text(spec['doc_status'])],
      ['requirements', requirements.map((r) => String(r['ref']))],
      // 이 파일이 어느 시점의 스냅샷인지 — 버전 지정 조회의 근거가 된다
      ['basis_superseded', spec['basis_superseded'] === true],
      ['parent', ancestors.at(-1)?.key ?? null],
      ['ancestors', ancestors.map((a) => a.key)],
      ['area', area],
      ['content_hash', text(spec['content_hash'])],
      // 무엇으로 읽었나 — 작업으로 읽었으면 그 작업의 키도(REQ-API-249)
      ['read_as', String(spec['read_as'])],
      ['task', text(spec['task'])],
    ]);
    return {
      markdown: `${frontmatter}${String(spec['body_md'] ?? '')}`,
      updatedAt: spec['updated_at'] == null ? null : toDate(spec['updated_at']),
      readAs: spec['read_as'] as SpecReadAs,
      task: text(spec['task']),
      meta: {
        key: String(spec['key']),
        type: String(spec['type']),
        version: typeof spec['version_no'] === 'number' ? spec['version_no'] : null,
        status: text(spec['doc_status']),
        contentHash: text(spec['content_hash']),
        area,
        body: String(spec['body_md'] ?? ''),
      },
    };
  }

  /**
   * 맨 위부터 부모까지의 조상 — 자기 자신은 빼고, 가까운 것이 뒤다. 트리는 사이클을 막고 있지만(EP-SPEC-15)
   * 읽는 쪽이 그것을 믿고 끝없이 돌지 않게 깊이에 상한을 둔다.
   */
  private async ancestorsOf(specId: string): Promise<{ key: string; type: string }[]> {
    const { rows } = await this.db.execute<{ key: string; type: string }>(sql`
      WITH RECURSIVE up AS (
        SELECT p.id, p.key, p.type::text AS type, p.parent_id, 1 AS depth
          FROM spec c JOIN spec p ON p.id = c.parent_id
         WHERE c.id = ${specId}
        UNION ALL
        SELECT p.id, p.key, p.type::text, p.parent_id, up.depth + 1
          FROM up JOIN spec p ON p.id = up.parent_id
         WHERE up.depth < ${ANCESTOR_DEPTH_LIMIT}
      )
      SELECT key, type FROM up ORDER BY depth DESC
    `);
    return rows;
  }

  /**
   * EP-MIR-02 — `llms.txt`. 스펙 트리의 색인이다(llms.txt v2 형식).
   *
   * 에이전트가 처음 붙었을 때 "이 프로젝트에 무엇이 있나"를 한 파일로 answer 한다 —
   * 트리 API 를 부르지 못하는 소비자(웹 크롤러·다른 도구)도 같은 지도를 본다.
   */
  async llmsTxt(input: {
    projectId: string;
    projectName: string;
    /** 링크 — 기본은 HTTP · 디스크 미러의 `./specs/<키>.md`. 내보내기(EP-MIR-03)는 zip 안의 경로를 준다 */
    linkOf?: (key: string) => string;
    /** 색인할 문서 — 내보내기는 zip에 담은 것을 준다(기준선 · 최신). 없으면 승인본 트리다 */
    nodes?: readonly SpecTreeNode[];
  }): Promise<string> {
    const nodes = input.nodes ?? (await this.tree({ projectId: input.projectId }));
    const linkOf = input.linkOf ?? ((key: string): string => `./specs/${safePathSegment(key)}.md`);
    const lines = [
      `# ${input.projectName}`,
      '',
      text('export.index_lead'),
      '',
      text('export.index_specs'),
      '',
    ];
    for (const node of nodes) {
      const status = node.doc_status === null ? 'draft' : node.doc_status;
      // 링크는 디스크 미러가 쓰는 파일 이름과 같다 — 보통 키는 그대로이고, `/` 같은 글자는 `%XX` 라
      // HTTP 경로(EP-MIR-01)로 따라가도 원래 키로 풀린다(REQ-API-235)
      lines.push(`- [${node.title}](${linkOf(node.key)}): ${node.type} · ${status}`);
    }
    return `${lines.join('\n')}\n`;
  }

  // ── 내부 ─────────────────────────────────────────────────────────────────

  /**
   * 웹 딥링크 — E10-S04.
   *
   * 에이전트가 초안을 저장하고 "확인해주세요"라고만 말하면 사람은 그 문서를 찾아 들어가야
   * 한다. 링크 하나가 그 왕복을 없앤다 — 터미널과 웹이 같은 초안을 오가는 D-09 의 실물이다.
   * **이것은 사람이 눌러 여는 주소다** — 그래서 `NERV_WEB_URL` 이다(2026-09-13 · REQ-CB-036).
   * 이름이 하나였을 때는 화면 주소와 API 주소가 같은 값이라 이 자리가 어느 쪽을 원하는지
   * 보이지 않았다. 화면을 CDN 으로 내보내면 그 둘은 다른 호스트가 되고, 그때 이 링크가
   * API 오리진을 가리키면 에이전트가 대화에 붙인 링크가 **열리지 않는다.**
   *
   * 절대 URL 은 값이 있을 때만 만든다 — 기본값으로 채우지 않는다(환경마다 호스트가 다르고,
   * 없는 배치에서는 경로가 맞는 답이다). 그래서 `webUrlFromEnv()` 를 쓰지 않고 직접 읽는다.
   */
  /**
   * 받은 요청의 **그 카드** 주소 — 문서 주소(`webUrl`)와 같은 규칙으로 앞문을 붙인다. 예전에는 이
   * 자리만 `'/inbox'` 를 그대로 돌려줘, 배포에서도 터미널에 누를 수 없는 상대 경로가 찍혔다.
   */
  /**
   * 그 버전의 문서 주소 — 바로 승인의 응답이 쓴다(REQ-API-287). 승인됐으면 기본 주소(승인본)이고,
   * 아직 검토 중이면 그 버전을 연다(`webUrl` 의 규칙 그대로).
   */
  async versionWebUrl(tx: Tx | NervDb, projectId: string, specVersionId: string): Promise<string> {
    const { rows } = await tx.execute<{ spec_id: string; version_no: number }>(sql`
      SELECT spec_id, version_no FROM spec_version WHERE id = ${specVersionId}
    `);
    const row = rows[0];
    // 부르는 쪽은 방금 같은 트랜잭션에서 그 버전을 옮겼다 — 없으면 문서를 못 찾은 `webUrl` 과 같은 답이다
    if (row === undefined) {
      const base = process.env['NERV_WEB_URL'];
      return base === undefined || base === '' ? '/' : `${base.replace(/\/$/, '')}/`;
    }
    return this.webUrl(tx, projectId, row.spec_id, Number(row.version_no));
  }

  /** 받은 요청의 그 카드 — 결정을 기다리는 곳이다(REQ-API-177) */
  inboxUrl(approvalId: string): string {
    const path = `/inbox?focus=${approvalId}`;
    const base = process.env['NERV_WEB_URL'];
    return base === undefined || base === '' ? path : `${base.replace(/\/$/, '')}${path}`;
  }

  /**
   * 문서 주소. `versionNo` 를 주면 **그 버전을 연다**(`?v=` · 2026-09-24 SPEC-01 · REQ-API-182) — 승인본
   * 위에 초안을 쓴 에이전트가 건넨 주소를 누른 사람은 승인본에 섰고, 새 초안이 있다는 말은 화면
   * 어디에도 없었다. 기본(버전 없음)은 여전히 최신 승인본이다(REQ-WEB-011).
   */
  private async webUrl(
    tx: Tx | NervDb,
    projectId: string,
    specId: string,
    versionNo?: number,
  ): Promise<string> {
    const { rows } = await tx.execute<{ slug: string; key: string }>(sql`
      SELECT p.slug, s.key FROM spec s JOIN project p ON p.id = s.project_id
       WHERE s.id = ${specId} AND p.id = ${projectId}
    `);
    const row = rows[0];
    // **기본이 그 버전을 열지 않을 때만** 버전을 싣는다 — 승인본이 없으면 기본이 곧 그 초안이고,
    // 뜻 없는 인자를 주소에 남기지 않는다(REQ-WEB-163 의 규칙)
    let pin = '';
    if (versionNo !== undefined) {
      const { rows: approved } = await tx.execute<{ n: number | null }>(sql`
        SELECT max(version_no) FILTER (WHERE status = 'approved')::int AS n
          FROM spec_version WHERE spec_id = ${specId}
      `);
      const approvedNo = approved[0]?.n ?? null;
      if (approvedNo !== null && approvedNo !== versionNo) pin = `?v=${String(versionNo)}`;
    }
    const path = row === undefined ? '/' : `/p/${row.slug}/specs/${row.key}${pin}`;
    const base = process.env['NERV_WEB_URL'];
    return base === undefined || base === '' ? path : `${base.replace(/\/$/, '')}${path}`;
  }

  /**
   * 선언 관계 — **주지 않았으면 건드리지 않는다.** 그 구분이 이 래퍼의 전부다:
   * 본문만 고치는 저장이 매번 선언 관계를 쓸어버리면 아무도 관계를 선언하지 않게 된다.
   */
  private async syncDeclared(
    tx: Tx,
    projectId: string,
    specId: string,
    declared: readonly { to: string; kind: string }[] | undefined,
  ): Promise<string[] | null> {
    if (declared === undefined) return null;
    return this.relationService.syncDeclared(tx, { projectId, specId, declared });
  }

  /**
   * REQ-API-024 — 저장 커밋과 **같은 트랜잭션**에서 참조 관계를 동기화한다(E09-S09).
   *
   * 같은 트랜잭션이어야 하는 이유: 본문과 관계가 갈라지면 역참조 조회가 거짓말을 하고,
   * 거짓말하는 역참조는 없느니만 못하다(수정 전 영향 확인의 근거이기 때문이다).
   */
  private async syncRelations(
    tx: Tx,
    projectId: string,
    specId: string,
    bodyMd: string,
  ): Promise<RelationSyncResult> {
    const { rows } = await tx.execute<{ key: string }>(
      sql`SELECT key FROM spec WHERE id = ${specId}`,
    );
    return this.relationService.syncFromBody(tx, {
      projectId,
      specId,
      specKey: rows[0]?.key ?? '',
      bodyMd,
    });
  }

  private async requireSpec(
    tx: Tx,
    projectId: string,
    key: string,
  ): Promise<{ id: string; title: string; parent_id: string | null; archived_at: unknown }> {
    const { rows } = await tx.execute<{
      id: string;
      title: string;
      parent_id: string | null;
      archived_at: unknown;
    }>(
      sql`SELECT id, title, parent_id, archived_at FROM spec WHERE project_id = ${projectId} AND key = ${key}`,
    );
    const spec = rows[0];
    if (spec === undefined) {
      throw new NervError(NERV_ERROR.PRECONDITION, msg('error.spec.not_found'), {
        kind: 'not_found',
        spec: key,
      });
    }
    return spec;
  }

  /**
   * 문서 정보 · 보관 · 복구는 사람이 웹에서 한다(REQ-API-111). **대신 갈 곳은 그 문서다**
   * (2026-10-04 · REQ-API-256) — 예전에는 `/settings` 를 줘서, 에이전트가 사람에게 건넨 링크가
   * 이 문서의 [문서 정보]가 아니라 프로젝트 설정을 열었다.
   */
  private async assertHumanForSpec(
    actor: Actor,
    projectId: string,
    specKey: string,
  ): Promise<void> {
    if (!actor.isAgent) return;
    const { rows } = await this.db.execute<{ id: string }>(
      sql`SELECT id FROM spec WHERE project_id = ${projectId} AND key = ${specKey}`,
    );
    const specId = rows[0]?.id;
    assertHuman(
      actor,
      'spec_meta',
      specId === undefined ? undefined : await this.webUrl(this.db, projectId, specId),
    );
  }

  /**
   * **보관한 문서는 고치지 않는다**(2026-10-04 · REQ-API-257). 보관은 "이 문서는 더 이상 기준이
   * 아니다" 이고, 그 위에 초안을 쓰거나 검토를 요청하면 목록에 없는 문서가 조용히 다시 자란다.
   * 이어 쓰려면 사람이 먼저 복구한다 — `web_url` 이 그 [복구] 단추가 있는 자리다.
   */
  private async requireLiveSpec(tx: Tx, projectId: string, specId: string): Promise<void> {
    const { rows } = await tx.execute<{ key: string; archived_at: unknown }>(
      sql`SELECT key, archived_at FROM spec WHERE id = ${specId}`,
    );
    const row = rows[0];
    if (row?.archived_at == null) return;
    throw new NervError(NERV_ERROR.PRECONDITION, msg('error.spec.archived', { key: row.key }), {
      kind: 'spec_archived',
      spec: row.key,
      web_url: await this.webUrl(tx, projectId, specId),
    });
  }

  /** candidate 가 root 의 자손이거나 root 자신인가 — 트리 사이클 판정(EP-SPEC-15). */
  private async isDescendant(tx: Tx, rootId: string, candidateId: string): Promise<boolean> {
    if (rootId === candidateId) return true;
    const { rows } = await tx.execute<{ id: string }>(sql`
      WITH RECURSIVE down AS (
        SELECT id FROM spec WHERE id = ${rootId}
        UNION
        SELECT c.id FROM spec c JOIN down ON c.parent_id = down.id
      )
      SELECT id FROM down WHERE id = ${candidateId}
    `);
    return rows.length > 0;
  }

  /**
   * 이 초안의 본문이 **직전 버전**(계보 `base_version_id`)보다 크게 줄었는가 — 사전 검토가 block 으로 잡는 그 판정이다
   * (REQ-API-271). `allow_shrink` 를 준 이어쓰기가 확인 기록을 남길지는 이것만 정한다. 첫 버전이면(계보가 없으면) 거짓이다.
   */
  /**
   * **검토 중인 개정판이 있으면 새 초안을 만들지 않는다**(2026-09-27 사람 결정 M4 · REQ-API-200). 초안 저장과
   * 되돌리기(REQ-API-308)가 같은 판정을 쓴다 — 가변 구간은 문서마다 하나다(3.5 §1.2).
   */
  private async assertNoReview(tx: Tx, projectId: string, specId: string): Promise<void> {
    const { rows: reviewing } = await tx.execute<{
      version_no: number;
      approval_id: string | null;
    }>(sql`
      SELECT sv.version_no,
             (SELECT a.id FROM approval a
               WHERE a.subject_type = 'spec_version' AND a.subject_id = sv.id
                 AND a.decision IS NULL
               ORDER BY a.requested_at DESC LIMIT 1) AS approval_id
        FROM spec_version sv
       WHERE sv.spec_id = ${specId} AND sv.status = 'in_review'
       ORDER BY sv.version_no DESC LIMIT 1
    `);
    const pending = reviewing[0];
    if (pending === undefined) return;
    throw new NervError(
      NERV_ERROR.PRECONDITION,
      msg('error.spec.in_review_pending', { n: pending.version_no }),
      {
        kind: 'in_review_pending',
        version_no: pending.version_no,
        approval_id: pending.approval_id,
        web_url:
          pending.approval_id === null
            ? await this.webUrl(tx, projectId, specId, pending.version_no)
            : this.inboxUrl(pending.approval_id),
      },
    );
  }

  private async shrunkFromBase(tx: Tx, draftId: string, nextBody: string): Promise<boolean> {
    const { rows } = await tx.execute<{ body_md: string }>(sql`
      SELECT b.body_md FROM spec_version d JOIN spec_version b ON b.id = d.base_version_id
       WHERE d.id = ${draftId}
    `);
    const base = rows[0]?.body_md;
    return base !== undefined && bodyChange(base, nextBody).shrunk.length > 0;
  }

  /**
   * 지금 열려 있는 초안 — **행을 잠그고** 읽는다(§1.4g).
   *
   * 잠그지 않으면 두 트랜잭션이 같은 해시를 읽고 둘 다 비교-교환을 통과한다. 제출·승인은
   * 이미 `FOR UPDATE` 로 직렬화하고 있었는데 정작 본문 저장만 비어 있었다(실측 2026-08-30:
   * 세 세션 동시 저장 → 3건 다 성공, 남은 본문은 하나).
   */
  private async currentDraft(
    tx: Tx,
    specId: string,
  ): Promise<{
    id: string;
    version_no: number;
    content_hash: string;
    edit_lease_user_id: string | null;
    edit_lease_session_id: string | null;
    edit_lease_expires_at: unknown;
  } | null> {
    const { rows } = await tx.execute<{
      id: string;
      version_no: number;
      content_hash: string;
      edit_lease_user_id: string | null;
      edit_lease_session_id: string | null;
      edit_lease_expires_at: unknown;
    }>(sql`
      SELECT id, version_no, encode(content_hash, 'hex') AS content_hash,
             edit_lease_user_id, edit_lease_session_id, edit_lease_expires_at
        FROM spec_version WHERE spec_id = ${specId} AND status = 'draft'
       ORDER BY version_no DESC LIMIT 1
         FOR UPDATE
    `);
    return rows[0] ?? null;
  }

  /**
   * 초안 편집 리스 — **보유자는 세션이다**(2026-08-30 개정 — 사람 결정).
   *
   * 예전 규칙은 "같은 사용자면 자동 인계"였다. 그런데 실제 배치는 **PAT 하나 = 사용자 하나 =
   * 세션 여럿**이다 — 같은 사람 이름으로 도는 병렬 에이전트 셋과 웹 탭 하나가 서로를 전혀
   * 막지 않았다. 리스는 있는데 아무것도 잠그지 않는 상태였다(실측 2026-08-30).
   *
   * 이제는 `(user, session)` 이 같아야 자기 리스다. 남의 리스 위에 쓰려면 `takeover: true` 를
   * **명시해야** 한다 — 죽은 세션이 30분짜리 리스를 쥔 채 사라지는 것이 가장 흔한 상황이라
   * 뺏는 경로가 없으면 사람이 갇힌다. 뺏은 사실은 이벤트에 남는다.
   */
  private async assertDraftLease(
    tx: Tx,
    draft: {
      edit_lease_user_id: string | null;
      edit_lease_session_id: string | null;
      edit_lease_expires_at: unknown;
    },
    actor: { userId: string; sessionId: string | null; takeover: boolean },
  ): Promise<boolean> {
    const holder = draft.edit_lease_user_id;
    if (holder === null) return false;
    const expires =
      draft.edit_lease_expires_at === null ? null : toDate(draft.edit_lease_expires_at);
    if (expires !== null && expires.getTime() <= Date.now()) return false; // 만료 — 비어 있다
    // **쥔 세션이 죽었으면 비어 있는 것과 같다**(2026-08-30 사람 결정). 하트비트는 60초마다
    // 오고 있었는데 리스가 그 신호를 안 봤다 — 크래시한 에이전트의 리스가 30분을 버텼다.
    if (await this.leaseSessionDead(tx, draft.edit_lease_session_id)) return false;
    // 같은 세션이 이어 쓰는 것 — 웹 탭(세션 없음)끼리도 같은 사람이면 한 자리로 본다
    if (holder === actor.userId && (draft.edit_lease_session_id ?? null) === actor.sessionId) {
      return false;
    }
    if (actor.takeover) return true; // 명시적으로 뺏었다 — 이벤트에 남긴다

    throw new NervError(NERV_ERROR.DRAFT_LEASED, msg('error.spec.draft_leased'), {
      kind: 'draft_leased',
      holder_user_id: holder,
      holder_session_id: draft.edit_lease_session_id,
      holder: await this.leaseHolderLabel(tx, draft),
      expires_at: expires?.toISOString() ?? null,
      // 막다른 길이 아니라는 것을 오류가 스스로 말한다 — 안 그러면 사람은 만료를 기다린다
      takeover: true,
    });
  }

  /**
   * 리스를 쥔 세션이 죽었나 — 하트비트 3주기(180초) 침묵이면 죽은 것으로 본다.
   *
   * 세션이 없는 표면(웹 탭)에는 적용하지 않는다: 하트비트가 없으니 판정할 근거도 없고,
   * 적용하면 사람이 20분 쓰는 동안 남이 그 자리를 가져간다.
   */
  private async leaseSessionDead(tx: Tx, sessionId: string | null): Promise<boolean> {
    if (sessionId === null) return false;
    const { rows } = await tx.execute<{ dead: boolean }>(sql`
      SELECT (state NOT IN ('pending', 'active', 'awaiting_input')
              OR coalesce(last_heartbeat_at, started_at)
                 < now() - ${sqlSeconds(LEASE_HEARTBEAT_GRACE_SECONDS)}
             ) AS dead
        FROM agent_session WHERE id = ${sessionId}
    `);
    // 세션 행이 없으면(지워졌다) 그 리스를 지킬 이유도 없다
    return rows[0]?.dead ?? true;
  }

  /** 누가 쥐고 있나 — 사람이 읽을 이름. 세션이면 에이전트·호스트, 아니면 사용자 표시 이름 */
  private async leaseHolderLabel(
    tx: Tx,
    draft: { edit_lease_user_id: string | null; edit_lease_session_id: string | null },
  ): Promise<string | null> {
    if (draft.edit_lease_session_id !== null) {
      const { rows } = await tx.execute<{ agent_type: string; hostname: string }>(sql`
        SELECT agent_type, hostname FROM agent_session WHERE id = ${draft.edit_lease_session_id}
      `);
      const row = rows[0];
      if (row !== undefined) return `${row.agent_type} · ${row.hostname}`;
    }
    if (draft.edit_lease_user_id === null) return null;
    const { rows } = await tx.execute<{ display_name: string }>(sql`
      SELECT display_name FROM "user" WHERE id = ${draft.edit_lease_user_id}
    `);
    return rows[0]?.display_name ?? null;
  }

  /**
   * 게이트 4축 추정 — 참조 수·파생 Task 수를 세고, **요구사항 델타를 본문에서 읽는다**.
   *
   * 예전에는 추가·삭제를 상수 0 으로 넘기고 '수정' 은 `requirement` 행의 **존재 여부**로
   * 근사했다. 그런데 그 표를 채우는 것은 임포터뿐이라(같은 파일 §diff 주석) 에이전트가 쓴
   * 스펙에는 행이 하나도 없다 — feature 타입이 부작용 0 + 민감도 1 = 1점으로 **T0** 이 되어
   * 사람 승인 없이 approved 로 갔다. 사람 승인 게이트(FR-06·D-06)가 새 문서에서 통째로
   * 열려 있었다는 뜻이다.
   *
   * 본문에서 요구사항을 읽는 함수는 이미 있었고(`specDelta` — 저장 응답이 쓴다) 게이트만
   * 그것을 쓰지 않았다. 기준은 **현재 approved 본문**이다: 새 문서면 이전이 없으므로 본문의
   * 요구사항 전부가 추가다.
   */
  private async assessGate(
    tx: Tx,
    projectId: string,
    specId: string,
    specType: string,
    specVersionId: string,
    /** 제출한 세션 — 재시도 신호의 셋째 길(그 세션이 올린 신고) */
    sessionId: string | null,
  ): Promise<{ gate: GateDecision; audit: GateAudit }> {
    const { rows } = await tx.execute<{
      referencing: number;
      tasks: number;
      requirements: number;
    }>(sql`
      SELECT
        (SELECT count(*)::int FROM spec_relation WHERE to_spec_id = ${specId}) AS referencing,
        (SELECT count(*)::int FROM task t JOIN spec_version sv ON sv.id = t.source_spec_version_id
          -- 보관한 작업은 티어를 올리지 않는다(REQ-API-286) — 중복이 영향 범위를 부풀린다
          WHERE sv.spec_id = ${specId} AND t.archived_at IS NULL) AS tasks,
        (SELECT count(*)::int FROM requirement WHERE spec_id = ${specId}) AS requirements
    `);
    const counts = rows[0] ?? { referencing: 0, tasks: 0, requirements: 0 };

    const { rows: bodies } = await tx.execute<{
      body_md: string;
      base_md: string | null;
      lineage_md: string | null;
    }>(sql`
      SELECT sv.body_md,
             (SELECT prev.body_md FROM spec_version prev
               WHERE prev.spec_id = sv.spec_id AND prev.status = 'approved' AND prev.id <> sv.id
               ORDER BY prev.version_no DESC LIMIT 1) AS base_md,
             -- 축소 신호의 기준은 **계보의 직전 버전**이다 — 사전 검토 · 검토 요청 창 · 승인 카드와 같다
             (SELECT b.body_md FROM spec_version b WHERE b.id = sv.base_version_id) AS lineage_md
        FROM spec_version sv WHERE sv.id = ${specVersionId}
    `);
    const delta = specDelta(bodies[0]?.base_md ?? null, bodies[0]?.body_md ?? '');

    // **프로젝트 정책을 읽는다**(2026-09-02). 경계와 동적 강화 스위치는 화면에서 고칠 수
    // 있는데 판정이 상수를 쓰고 있었다 — 고칠 수 있고 효과가 없는 값이 화면에 있으면,
    // 그것을 고친 사람은 게이트를 조인 줄 안다.
    const { rows: policyRows } = await tx.execute<{ gate_policy: unknown }>(sql`
      SELECT gate_policy FROM project WHERE id = ${projectId}
    `);
    // 정책이 깨져 있어도 판정을 멈추지 않는다 — 기본값으로 간다(보존 잡과 같은 규율)
    const { policy, valid } = effectiveGatePolicy(policyRows[0]?.gate_policy);
    if (!valid) {
      // **조용히 기본값으로 가지 않는다**(2026-09-28 · REQ-API-240) — 판정은 멈추지 않되 운영자가 알아야 한다.
      // 보존 잡(retention.job.ts)과 같은 규율이다. 예전에는 아무 기록 없이 리뷰 조건을 끈 채 통과시켰다
      this.logger.warn(
        `gate_policy 가 유효하지 않습니다 — 스펙 게이트는 기본값을 씁니다 (project=${projectId})`,
      );
    }
    // 끈 프로젝트에서는 신호를 세지 않으므로 찾지도 않는다
    const retry =
      policy.spec_gate.dynamic_escalation === false
        ? null
        : await this.retryEvidence(tx, { projectId, specId, sessionId });

    const axesInput = {
      specType,
      requirementsAdded: delta.requirements.added.length,
      requirementsRemoved: delta.requirements.removed.length,
      // 본문에서 읽은 수정이 우선이고, 행이 있는 문서(임포트본)는 그 존재도 신호로 쓴다
      requirementsModified:
        delta.requirements.modified.length > 0
          ? delta.requirements.modified.length
          : counts.requirements > 0
            ? 1
            : 0,
      bodyChanged: true,
      referencingSpecs: counts.referencing,
      derivedTasks: counts.tasks,
      // 승인된 약속이 사라지는 것은 되돌리기 어려운 변경이다(gate-tier 의 축)
      approvedRequirementsRemoved:
        bodies[0]?.base_md != null && delta.requirements.removed.length > 0,
    };
    const signals = {
      // **이 문서의 첫 approved 판인가**(2026-09-02 사람 결정). 새 문서는 되돌릴 이전
      // 버전이 없어 가역성 0, 아직 아무도 참조하지 않아 파급 0 이라 축이 구조적으로 낮게
      // 나온다 — 요구사항을 새로 세우는 feature 스펙이 3점(T1)으로 사람 없이 통과했다.
      // §2.4 표가 같은 문서에서 "신규 feature 스펙" 을 T2 예시로 드는데도 그랬다.
      firstApprovedVersion: bodies[0]?.base_md == null,
      repeatedFailures: retry !== null,
      // 직전 버전(계보)보다 크게 줄었는가 — 사전 검토의 `base-continuity` 와 같은 기준이다(REQ-API-273)
      bodyShrunk:
        bodies[0]?.lineage_md != null &&
        bodyChange(bodies[0].lineage_md, bodies[0].body_md).shrunk.length > 0,
    };
    const decision = decideGate(inferAxes(axesInput), signals, {
      boundaries: policy.spec_gate.tier_boundaries,
      dynamicEscalation: policy.spec_gate.dynamic_escalation,
    });
    // **다시 계산할 재료를 함께 돌려준다**(2026-10-15 · 사람 결정 · REQ-API-303) — 정책 버전 대신 판정에 쓴 정책의
    // 지문과 축에 넣은 값이다. 이 둘과 지문이 가리키는 정책 본문(`project.updated`)이면 같은 판정이 다시 나온다
    const audit: GateAudit = {
      policyFingerprint: policyFingerprint(policy),
      policyFallback: !valid,
      inputs: {
        spec_type: axesInput.specType,
        requirements_added: axesInput.requirementsAdded,
        requirements_removed: axesInput.requirementsRemoved,
        requirements_modified: axesInput.requirementsModified,
        referencing_specs: axesInput.referencingSpecs,
        derived_tasks: axesInput.derivedTasks,
        approved_requirements_removed: axesInput.approvedRequirementsRemoved,
        first_approved_version: signals.firstApprovedVersion,
        retry_reported: signals.repeatedFailures,
        body_shrunk: signals.bodyShrunk,
      },
    };
    // 신호의 근거를 남긴다 — 카드가 신호 곁에 원문으로 가는 링크를 그린다(REQ-API-189)
    return {
      gate:
        retry !== null && decision.signals.includes('retry_threshold')
          ? { ...decision, evidence: [retry] }
          : decision,
      audit,
    };
  }

  /**
   * **재시도 신호 — 같은 실패 3회 신고**(2026-09-26 사람 결정 · REQ-API-189 · spec-workflow §2.4).
   *
   * 서버는 테스트 결과를 받지 않는다 — 증적에 통과·실패 열이 없고 웹훅은 PR·커밋의 존재만 적는다.
   * 그래서 실패를 직접 세지 않고, 에이전트가 **`e2e-fail-3x`**(clemvion 에서 옮긴 어휘 — 같은
   * 실패 3회 반복)로 올린 에스컬레이션을 센다. 질문(`question.escalate`)과 발견 처분
   * (`resolution.escalate_reason`) 두 곳이다. 한 건이면 선다 — 임계 3 은 어휘 안에 이미 있다.
   *
   * 신고가 이 스펙에 **닿는 길은 셋**이다: ① 질문의 스펙이거나 발견이 이 스펙의 버전·요구사항을
   * 가리킨다 · ② 질문·리뷰의 작업이 이 스펙에서 파생됐다 · ③ 신고한 세션이 이번 제출의 세션이다.
   * 다른 문서의 실패는 세지 않는다.
   *
   * **사람이 이 스펙을 마지막으로 승인한 뒤**의 신고만 센다 — 신호가 요구하는 것은 "사람이 한 번
   * 본다" 이고, 사람이 승인했으면 본 것이다. 자동 통과(T0·T1 — `approved_by_user_id` 가 비어 있다)는
   * 아무도 보지 않았으므로 창을 닫지 않는다. `infra`(환경 탓)·`sensitive-fix`(민감도)는 실패가 아니다.
   * 가장 최근의 신고 하나를 근거로 돌려준다.
   */
  private async retryEvidence(
    tx: Tx,
    input: { projectId: string; specId: string; sessionId: string | null },
  ): Promise<GateEvidence | null> {
    const { rows } = await tx.execute<{
      kind: 'question' | 'finding';
      id: string;
      title: string;
      at: string;
      task_key: string | null;
      session_id: string | null;
    }>(sql`
      WITH versions AS (SELECT id FROM spec_version WHERE spec_id = ${input.specId}),
           reqs AS (SELECT id FROM requirement WHERE spec_id = ${input.specId}),
           derived AS (
             SELECT t.id FROM task t
              WHERE t.project_id = ${input.projectId}
                AND (t.source_spec_version_id IN (SELECT id FROM versions)
                     OR t.source_requirement_id IN (SELECT id FROM reqs))),
           esc AS (
             SELECT 'question' AS kind, q.id, q.title, q.asked_at AS at, q.spec_id, q.task_id,
                    q.agent_session_id AS session_id,
                    NULL::uuid AS finding_version_id, NULL::uuid AS finding_requirement_id
               FROM question q
              WHERE q.project_id = ${input.projectId} AND q.escalate = 'e2e-fail-3x'
             UNION ALL
             SELECT 'finding', f.id, f.title, r.created_at, NULL::uuid, rs.task_id,
                    r.actor_session_id, f.spec_version_id, f.requirement_id
               FROM resolution r
               JOIN finding f ON f.id = r.finding_id
          LEFT JOIN review_session rs ON rs.id = f.last_session_id
              WHERE f.project_id = ${input.projectId}
                AND r.kind = 'escalated' AND r.escalate_reason = 'e2e-fail-3x')
      SELECT e.kind, e.id, e.title, t.key AS task_key, e.session_id,
             to_char(e.at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS at
        FROM esc e
   LEFT JOIN task t ON t.id = e.task_id
       -- **사람이 승인한** 마지막 버전 이후 — 자동 통과(T0·T1)는 아무도 보지 않았으므로 창을 닫지 않는다
       WHERE e.at > coalesce((SELECT max(approved_at) FROM spec_version
                               WHERE spec_id = ${input.specId} AND approved_by_user_id IS NOT NULL),
                             '-infinity'::timestamptz)
         AND (e.spec_id = ${input.specId}
              OR e.finding_version_id IN (SELECT id FROM versions)
              OR e.finding_requirement_id IN (SELECT id FROM reqs)
              OR e.task_id IN (SELECT id FROM derived)
              OR (${input.sessionId}::uuid IS NOT NULL AND e.session_id = ${input.sessionId}::uuid))
       ORDER BY e.at DESC
       LIMIT 1
    `);
    const row = rows[0];
    return row === undefined
      ? null
      : {
          signal: 'retry_threshold',
          kind: row.kind,
          id: row.id,
          title: row.title,
          task_key: row.task_key,
          session_id: row.session_id,
          at: row.at,
        };
  }

  /**
   * **제출 때의 판정을 읽는다**(2026-09-26 · spec-workflow §2.4). 슬롯 수는 제출 때 정해지므로,
   * 승인 때 다시 계산하면 그 사이에 올라온 신고나 늘어난 파생 작업이 기록의 티어만 바꿔 슬롯과
   * 어긋난다(`spec.approved` 의 티어는 플랜 게이트가 읽는다). 제출 이벤트가 없는 옛 버전만
   * 다시 계산한다.
   *
   * **적용 정책 지문도 그대로 기록한다**(2026-10-15 · REQ-API-303) — 승인 때의 정책이 아니라 판정 때의 정책이다. 지문이
   * 생기기 전의 제출이면 `null` 이다(지금 정책으로 채우면 그때의 판정을 거짓으로 설명한다).
   */
  private async submittedGate(
    tx: Tx,
    input: { projectId: string; specId: string; specType: string; specVersionId: string },
  ): Promise<ApprovedGate> {
    const { rows } = await tx.execute<{ tier: string | null; fingerprint: string | null }>(sql`
      SELECT e.payload->>'gate_tier' AS tier, e.payload->>'policy_fingerprint' AS fingerprint
        FROM event e
       WHERE e.type = ${NERV_EVENT.SPEC_SUBMITTED} AND e.subject_id = ${input.specVersionId}
         AND e.payload ? 'gate_tier'
       ORDER BY e.occurred_at DESC
       LIMIT 1
    `);
    const tier = rows[0]?.tier;
    if (tier === 'T0' || tier === 'T1' || tier === 'T2' || tier === 'T3') {
      return {
        tier,
        autoPass: tier === 'T0' || tier === 'T1',
        policyFingerprint: rows[0]?.fingerprint ?? null,
      };
    }
    const { gate, audit } = await this.assessGate(
      tx,
      input.projectId,
      input.specId,
      input.specType,
      input.specVersionId,
      null,
    );
    return { tier: gate.tier, autoPass: gate.autoPass, policyFingerprint: audit.policyFingerprint };
  }

  /** 승인 확정 — 이전 approved 를 superseded 로 밀고 참조 전파 신호를 낸다. */
  private async approveInTx(
    tx: Tx,
    emit: (
      input: Parameters<Parameters<EventService['transact']>[0]>[1] extends (i: infer I) => unknown
        ? I
        : never,
    ) => Promise<unknown>,
    input: {
      projectId: string;
      specVersionId: string;
      specId: string;
      approverUserId: string | null;
      /**
       * **누구의 제출이 통과했는가**(2026-09-07 · REQ-API-128).
       *
       * `approverUserId` 는 "누가 승인했나" 이고 자동 통과(T0·T1)에서는 정당하게 NULL 이다 —
       * 사람이 승인하지 않았다는 사실이 참이기 때문이다. 그런데 이벤트의 액터까지 NULL 이면
       * 실데이터 승인 65건 중 56건이 **누가 일으켰는지 말하지 못한다**(FR-16). 둘은 다른
       * 물음이라 자리를 나눈다: 액터는 그 제출을 한 사람·세션이다.
       */
      actor: { userId: string | null; sessionId: string | null; isAgent: boolean };
      gate: ApprovedGate;
    },
  ): Promise<void> {
    // 되돌리기로 만든 버전인가(REQ-API-308) — 승인 이벤트가 제출 이벤트와 같은 값을 남긴다
    const { rows: origin } = await tx.execute<{ reverted_to_version_no: number | null }>(
      sql`SELECT reverted_to_version_no FROM spec_version WHERE id = ${input.specVersionId}`,
    );

    // 같은 Spec 의 이전 approved 를 superseded 로 (서버 자동 전이 — §1.2)
    const { rows: superseded } = await tx.execute<{ id: string }>(sql`
      UPDATE spec_version
         SET status = 'superseded', superseded_by_version_id = ${input.specVersionId}
       WHERE spec_id = ${input.specId} AND status = 'approved' AND id <> ${input.specVersionId}
      RETURNING id
    `);

    await tx.execute(sql`
      UPDATE spec_version
         SET status = 'approved', approved_at = now(), approved_by_user_id = ${input.approverUserId}
       WHERE id = ${input.specVersionId}
    `);
    await tx.execute(
      sql`UPDATE spec SET current_version_id = ${input.specVersionId} WHERE id = ${input.specId}`,
    );

    const { moved } = await this.syncRequirements(tx, {
      projectId: input.projectId,
      specId: input.specId,
      specVersionId: input.specVersionId,
    });

    await emit({
      type: NERV_EVENT.SPEC_APPROVED,
      projectId: input.projectId,
      subjectType: 'spec_version',
      subjectId: input.specVersionId,
      subjectKey: await this.keyOfVersion(tx, input.specVersionId),
      actorUserId: input.actor.userId,
      actorSessionId: input.actor.sessionId,
      isAgent: input.actor.isAgent,
      fromState: 'in_review',
      toState: 'approved',
      // 제출 때의 판정을 그대로 기록한다 — 적용 정책 지문까지(2026-10-15 · REQ-API-303). 지문이 없던 옛 제출이면 빈다
      payload: {
        gate_tier: input.gate.tier,
        auto_passed: input.gate.autoPass,
        ...(input.gate.policyFingerprint === null
          ? {}
          : { policy_fingerprint: input.gate.policyFingerprint }),
        ...revertedPayload(origin[0]?.reverted_to_version_no ?? null),
        // 다른 문서에서 소유가 풀린 번호를 옮겨 왔으면 남긴다(REQ-API-309) — 요구사항의 주인이 바뀐 기록이다
        ...(moved.length === 0 ? {} : { requirements_moved: moved }),
      },
    });

    // **변경 요청의 세 축**(2026-10-16 · spec-workflow §3.3 · REQ-API-331) — 고른 제안(파생 · 재검증 작업을 만들고 미착수 작업을
    // 보관한다)과 바뀌거나 빠진 요구사항의 작업을 쥔 세션의 사람에게 critical 알림. 아래 재브리핑보다 **먼저** 한다 — 보관한
    // 작업은 재브리핑을 받지 않고, 새로 만든 작업은 이 승인본을 기준으로 삼는다
    await changeRequestApprovedInTx(tx, emit, {
      projectId: input.projectId,
      specId: input.specId,
      versionId: input.specVersionId,
      approverUserId: input.approverUserId,
      actor: input.actor,
    });

    for (const old of superseded) {
      await emit({
        type: NERV_EVENT.SPEC_SUPERSEDED,
        projectId: input.projectId,
        subjectType: 'spec_version',
        subjectId: old.id,
        actorUserId: input.actor.userId,
        actorSessionId: input.actor.sessionId,
        isAgent: input.actor.isAgent,
        fromState: 'approved',
        toState: 'superseded',
      });

      // 기준 버전이 지나간 Task 에 재브리핑 플래그를 세운다(spec-workflow §3.3). **기준선으로 개발하는
      // 작업은 빼놓는다**(2026-09-27 사람 결정 M9 · REQ-API-210) — 세트가 약속이라 재브리핑을 받지
      // 않고, 옮기려면 기준선째 옮긴다. 표시만 남기면 해소할 방법이 없는 배지가 된다
      const { rows: rebriefed } = await tx.execute<{ id: string }>(sql`
        UPDATE task SET rebrief_required_at = now()
         WHERE source_spec_version_id = ${old.id} AND status NOT IN ('done', 'blocked')
           AND baseline_id IS NULL
           -- 보관한 작업에는 재브리핑을 부르지 않는다(REQ-API-286)
           AND archived_at IS NULL
        RETURNING id
      `);
      for (const task of rebriefed) {
        await emit({
          type: NERV_EVENT.TASK_REBRIEF_REQUIRED,
          projectId: input.projectId,
          subjectType: 'task',
          subjectId: task.id,
          actorUserId: input.actor.userId,
          actorSessionId: input.actor.sessionId,
          isAgent: input.actor.isAgent,
        });
      }
    }

    // 참조 전파 — 이 스펙을 참조하는 문서에 재검토 신호(§3.3). **문서마다 한 번**이다(2026-09-27 ·
    // REQ-API-221) — 관계 행마다 내던 동안 두 종류(참조 · 의존)로 가리키는 문서는 같은 요청을 두 번 받았다.
    // 행위자는 승인한 사람(자동 통과면 제출한 사람)이다 — 비어 있던 동안 "자기 행동의 알림은 보내지
    // 않는다" 가 적용되지 않아, 승인한 사람도 자기 승인의 재검토 요청을 받았다
    const { rows: referencing } = await tx.execute<{ from_spec_id: string }>(
      sql`SELECT DISTINCT from_spec_id FROM spec_relation WHERE to_spec_id = ${input.specId}`,
    );
    for (const ref of referencing) {
      await emit({
        type: NERV_EVENT.SPEC_RECHECK_REQUESTED,
        projectId: input.projectId,
        subjectType: 'spec',
        subjectId: ref.from_spec_id,
        actorUserId: input.actor.userId,
        actorSessionId: input.actor.sessionId,
        isAgent: input.actor.isAgent,
        payload: { because_of: input.specId },
      });
    }
  }

  /** pending Approval 재사용 — 같은 초안을 다시 제출해도 카드가 늘지 않는다(§2.5). */
  private async ensurePendingApproval(
    tx: Tx,
    input: {
      projectId: string;
      specVersionId: string;
      specType: string;
      requestedByUserId: string;
      requestedBySessionId: string | null;
      /** 필요 승인자 수 — 게이트가 정한다(T3 는 2, 그 밖은 1) */
      requiredApprovers: number;
    },
  ): Promise<{
    approvalId: string;
    slots: number;
    roleSlot: string | null;
    relaxed: boolean;
    /** 이번 호출이 **새로 만든** 슬롯 — 알림은 이 목록으로 나간다 */
    created: { id: string; role: string | null }[];
  }> {
    const { rows: existing } = await tx.execute<{ id: string; assignee_role: string | null }>(sql`
      SELECT id, assignee_role::text AS assignee_role FROM approval
       WHERE project_id = ${input.projectId} AND subject_type = 'spec_version'
         AND subject_id = ${input.specVersionId} AND decision IS NULL
       ORDER BY assignee_role NULLS FIRST
    `);

    // **필요한 만큼만 채운다.** 재제출로 다시 들어와도 남아 있는 대기 슬롯을 세고 부족분만
    // 만든다 — 그래야 §2.5 의 "카드가 중복 생성되지 않는다" 가 슬롯 모델에서도 참이다.
    const slotRole = SPEC_APPROVER_ROLES[input.specType] ?? null;
    const wanted = Math.max(1, input.requiredApprovers);
    // **승인 가능한 사람이 필요 수보다 적으면 그 수만큼만 세운다**(§2.3 소규모 완화).
    // 이 완화가 없으면 사람이 둘뿐인 프로젝트에서 T3 문서는 영영 닫히지 않는다.
    const { rows: pool } = await tx.execute<{ n: number }>(sql`
      SELECT count(DISTINCT m.user_id)::int AS n FROM membership m
        JOIN project p ON p.id = ${input.projectId}
       WHERE m.org_id = p.org_id AND (m.project_id = p.id OR m.project_id IS NULL)
         AND m.role::text IN (${sql.join(
           DECIDER_ROLES.map((r) => sql`${r}`),
           sql`, `,
         )}${slotRole === null ? sql`` : sql`, ${slotRole}`})
         AND m.user_id <> ${input.requestedByUserId}
    `);
    const approvable = pool[0]?.n ?? 0;
    const required = Math.max(1, Math.min(wanted, approvable === 0 ? 1 : approvable));
    const relaxed = required < wanted;

    // 슬롯 2 이후는 문서 타입의 직군 큐다. 그 역할의 멤버가 0명이면 기본 큐로 **강등**한다 —
    // 승인자를 산출할 수 없다고 제출을 막으면, 직군이 비어 있는 팀은 그 타입의 문서를
    // 영영 확정하지 못한다(§2.3 이 완화를 문장으로 적어 둔 자리다).
    let roleSlot: string | null = slotRole;
    if (slotRole !== null && required > 1) {
      const { rows: members } = await tx.execute<{ n: number }>(sql`
        SELECT count(*)::int AS n FROM membership m
          JOIN project p ON p.id = ${input.projectId}
         WHERE m.org_id = p.org_id AND (m.project_id = p.id OR m.project_id IS NULL)
           AND m.role::text = ${slotRole}
      `);
      if ((members[0]?.n ?? 0) === 0) {
        this.logger.warn(`직군 슬롯 강등 — ${slotRole} 멤버가 없다. 기본 큐로 세운다`);
        roleSlot = null;
      }
    }

    // **남아 있는 슬롯은 이번 라운드의 슬롯이다**(2026-09-26 · REQ-API-140). T3 의 두 슬롯 중 하나만 거절되면
    // 문서는 초안으로 가고 다른 슬롯은 결정 없이 남는다. 다시 제출하면 그 슬롯을 재사용하는데, 요청 시각이 옛
    // 라운드의 것이라 정족수가 "이번 라운드에 요청된 슬롯" 을 셀 때 빠졌다 — 필요 수가 1 이 되어 새 슬롯 하나의
    // 승인으로 문서가 확정됐다(L2 실측 · 결정 철회 검토). 재사용하는 순간 이번 제출의 요청으로 다시 찍는다 —
    // 제출과 같은 트랜잭션의 `now()` 라 `submitted_at` 과 같다. 대기 시간 · 요청자도 이번 제출의 것이 된다.
    if (existing.length > 0) {
      await tx.execute(sql`
        UPDATE approval
           SET requested_at = now(),
               requested_by_user_id = ${input.requestedByUserId},
               requested_by_session_id = ${input.requestedBySessionId}
         WHERE id IN (${sql.join(
           existing.map((row) => sql`${row.id}`),
           sql`, `,
         )})
      `);
    }

    let first = existing[0]?.id ?? null;
    const created: { id: string; role: string | null }[] = [];
    // **빠진 쪽을 채운다**(2026-10-15 · REQ-API-304). 슬롯 하나는 기본 큐(NULL), 나머지가 직군 슬롯이다. 순번으로 정하던
    // 동안 남은 자리가 직군 슬롯이면(기본 큐 자리가 승인 · 거절된 뒤 만료 · 거절로 라운드가 닫혔다) 새 자리도 직군 슬롯이
    // 되어 두 자리가 모두 같은 역할이었다 — 기본 큐 자리가 없으면 그것부터 만든다
    let hasDefault = existing.some((row) => row.assignee_role === null);
    for (let i = existing.length; i < required; i += 1) {
      const approvalId = newId();
      const role = hasDefault ? roleSlot : null;
      hasDefault = true;
      await tx.execute(sql`
        INSERT INTO approval (id, project_id, subject_type, subject_id,
                              requested_by_user_id, requested_by_session_id, assignee_role)
        VALUES (${approvalId}, ${input.projectId}, 'spec_version', ${input.specVersionId},
                ${input.requestedByUserId}, ${input.requestedBySessionId},
                ${role}::member_role)
      `);
      created.push({ id: approvalId, role });
      first ??= approvalId;
    }
    return { approvalId: first!, slots: required, roleSlot, relaxed, created };
  }

  /**
   * 기존 스펙에 온 메타가 현재 값과 다른지 본다(REQ-API-021). 같으면 통과 — 멱등
   * 재호출은 같은 본문·같은 메타로 다시 오기 때문이다.
   *
   * **거절만 하고 길을 주지 않으면 그것이 막다른 길이다**(2026-09-22 · REQ-API-161).
   * 메타는 거버넌스 축이라 본문 저장 호출이 바꿀 수 없는 것이 맞지만(§2.2), 에이전트가
   * 받는 것이 409 하나뿐이면 **어디로 가야 하는지가 응답 어디에도 없다** — 그때 남는
   * 선택지는 사람에게 묻는 것이고, 묻는 데 필요한 주소조차 에이전트에게 없다.
   * 그 문서의 웹 주소를 함께 싣는다(`nerv_spec_draft_upsert` 성공 응답이 이미 주는 그 값).
   */
  private async assertMetaUnchanged(
    tx: Parameters<Parameters<NervDb['transaction']>[0]>[0],
    projectId: string,
    specId: string,
    input: DraftUpsertInput,
  ): Promise<void> {
    const { rows } = await tx.execute<{ parent_id: string | null; type: string; title: string }>(
      sql`SELECT parent_id, type::text AS type, title FROM spec WHERE id = ${specId}`,
    );
    const current = rows[0];
    if (current === undefined) return;
    const changed: string[] = [];
    if (input.parentId !== undefined && (input.parentId ?? null) !== current.parent_id) {
      changed.push('parent_id');
    }
    if (input.type !== undefined && input.type !== current.type) changed.push('type');
    if (input.title !== undefined && input.title !== current.title) changed.push('title');
    if (changed.length === 0) return;
    throw new NervError(NERV_ERROR.PRECONDITION, msg('error.spec.meta_change_not_allowed'), {
      kind: 'meta_change_not_allowed',
      fields: changed,
      endpoint: 'EP-SPEC-15',
      web_url: await this.webUrl(tx, projectId, specId),
    });
  }
}

/**
 * 줄 단위 diff — LCS 기반. 라이브러리를 넣지 않는 이유는 본문 diff 가 이 파일에서
 * **부차적**이기 때문이다(리뷰의 주 신호는 요구사항 델타다). 필요가 커지면 그때 교체한다.
 */
/**
 * 요구사항 행이 없는 문서의 델타 — 본문에서 읽어 같은 모양으로 만든다.
 *
 * 조회(`requirement_version`)와 **같은 필드 이름**을 낸다: 화면이 두 경로를 구분할 이유가
 * 없고, 구분하게 두면 한쪽만 고치는 날이 온다.
 */
function requirementDeltaFromBody(before: string, after: string): Record<string, unknown>[] {
  const from = requirementsOf(before);
  const to = requirementsOf(after);
  const refs = [...new Set([...from.keys(), ...to.keys()])].sort();
  return refs.map((ref) => {
    const a = from.get(ref);
    const b = to.get(ref);
    const delta =
      a === undefined ? 'added' : b === undefined ? 'removed' : a === b ? 'unchanged' : 'modified';
    return { ref, statement_md: b ?? a ?? '', delta };
  });
}

function lineDiff(before: string, after: string): { op: string; text: string }[] {
  const a = before.split('\n');
  const b = after.split('\n');
  const lcs: number[][] = Array.from({ length: a.length + 1 }, () =>
    new Array<number>(b.length + 1).fill(0),
  );
  for (let i = a.length - 1; i >= 0; i -= 1) {
    for (let j = b.length - 1; j >= 0; j -= 1) {
      const row = lcs[i];
      const next = lcs[i + 1];
      if (row === undefined || next === undefined) continue;
      row[j] = a[i] === b[j] ? (next[j + 1] ?? 0) + 1 : Math.max(next[j] ?? 0, row[j + 1] ?? 0);
    }
  }
  const out: { op: string; text: string }[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      out.push({ op: 'same', text: a[i] ?? '' });
      i += 1;
      j += 1;
    } else if ((lcs[i + 1]?.[j] ?? 0) >= (lcs[i]?.[j + 1] ?? 0)) {
      out.push({ op: 'del', text: a[i] ?? '' });
      i += 1;
    } else {
      out.push({ op: 'add', text: b[j] ?? '' });
      j += 1;
    }
  }
  while (i < a.length) out.push({ op: 'del', text: a[(i += 1) - 1] ?? '' });
  while (j < b.length) out.push({ op: 'add', text: b[(j += 1) - 1] ?? '' });
  return out;
}
