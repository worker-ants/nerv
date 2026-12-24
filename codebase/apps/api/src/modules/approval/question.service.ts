// 질문 에스컬레이션 · 폴링 · awaiting_input 전이
// 정본: docs/03-proposal/agent-integration.md §2.3·§5.3 · spec-workflow §6.3
//
// **멱등 재호출이 곧 폴링이다.** 에이전트에게는 서버 push 채널이 없으므로(Codex 에 channel
// capability 가 없다) 같은 멱등 키로 다시 부르면 그 질문의 현재 상태를 돌려준다 —
// 그래서 에이전트가 별도 폴링 루프를 스스로 만들 필요가 없다.
//
// 질문이 생기면 세션은 awaiting_input 으로 **대기한다**(P7 의 핵심). 임의로 판단하고 진행하는
// 대신 멈추는 것이 이 기능의 값이다.

import { Injectable, Logger } from '@nestjs/common';
import { escalateReason, msg, NERV_ERROR, NERV_EVENT, newId, questionUrgency } from '@nerv/schema';
import { sql } from 'drizzle-orm';
import { InjectDb } from '../../common/database.module.js';
import { assertVocab } from '../../common/query-vocab.js';
import type { NervDb } from '../../common/database.module.js';
import { entityRef } from '../../common/entity-ref.js';
import { assertHuman } from '../../common/human-only.js';
import type { Actor } from '../../common/human-only.js';
import { NervError } from '../../common/nerv-exception.filter.js';
import { EventService } from '../event/event.service.js';
import { closeRequestNotifications } from '../event/request-notifications.js';

type Tx = Parameters<Parameters<NervDb['transaction']>[0]>[0];

/**
 * long-poll 상한 — 하트비트 주기와 같은 값이다(agent-integration §2.3).
 * 요청 하나가 이보다 오래 붙잡혀 있으면 그건 대기가 아니라 누수다.
 */
const MAX_WAIT_SECONDS = 60;

export interface QuestionResult extends Record<string, unknown> {
  question_id: string;
  status: string;
  answer_key: string | null;
  answer_md: string | null;
  /**
   * **누가 언제 정했는가**(2026-09-07 · REQ-API-135).
   *
   * `answered_by_user_id` 는 처음부터 저장됐는데 어느 응답에도 실리지 않았다 — 스킬과
   * 카탈로그는 "답변·결정자를 확인" 하라고 말하고 있었다. 답변도 사람이 쓴 텍스트라(§6.3)
   * 누가 정한 것인지가 그 텍스트를 어떻게 읽을지를 바꾼다. 새 질문에서는 둘 다 null 이다.
   */
  answered_by: string | null;
  answered_at: string | null;
  /** 이 호출이 새 질문을 만들었는가 — false 면 폴링이었다 */
  created: boolean;
}

@Injectable()
export class QuestionService {
  private readonly logger = new Logger(QuestionService.name);

  constructor(
    private readonly events: EventService,
    @InjectDb() private readonly db: NervDb,
  ) {}

  /**
   * nerv_question_create — 생성과 폴링이 **같은 호출**이다.
   * 멱등 키(idempotency_key)가 같으면 새로 만들지 않고 현재 상태를 준다.
   */
  async create(input: {
    projectId: string;
    sessionId: string;
    /** 출처(`context`) — 키든 UUID 든 받는다(api.md §1.4b). 사람이 원문으로 가는 길이다 */
    taskId?: string | null;
    specId?: string | null;
    findingId?: string | null;
    /** 왜 사람을 부르는가 — 5종 어휘(spec-workflow §4.7) */
    escalate?: string | null;
    title: string;
    bodyMd?: string | null;
    options?: string[];
    urgency?: 'blocking' | 'normal';
    idempotencyKey?: string | undefined;
    /** 답을 이만큼 기다린다(초) — 에이전트에게 서버 push 채널이 없어서 있는 손잡이다 */
    waitSeconds?: number | undefined;
  }): Promise<QuestionResult> {
    // 어휘의 정본은 `@nerv/schema` 다 — 모르는 값은 거절이지 500 이 아니다(REQ-API-112)
    const escalate =
      input.escalate == null
        ? null
        : assertVocab([input.escalate], escalateReason.enumValues, 'escalate')[0];
    // 멱등 키가 있으면 그것으로, 없으면 (세션, 제목)으로 같은 질문을 찾는다
    const { rows: existing } = await this.db.execute<{
      id: string;
      status: string;
      answer_key: string | null;
      answer_md: string | null;
      answered_by: string | null;
      answered_at: string | null;
    }>(sql`
      SELECT q.id, q.status::text AS status, q.answer_key, q.answer_md,
             u.display_name AS answered_by, q.answered_at::text AS answered_at
        FROM question q
   LEFT JOIN "user" u ON u.id = q.answered_by_user_id
       WHERE q.project_id = ${input.projectId} AND q.agent_session_id = ${input.sessionId}
         AND q.title = ${input.title}
       ORDER BY q.asked_at DESC LIMIT 1
    `);
    const found = existing[0];
    if (found !== undefined) {
      // 폴링 — 새 카드를 만들지 않는다. 받은 요청이 같은 질문으로 덮이지 않게.
      const settled = await this.waitForAnswer(
        found.id,
        {
          status: found.status,
          answer_key: found.answer_key,
          answer_md: found.answer_md,
          answered_by: found.answered_by,
          answered_at: found.answered_at,
        },
        input.waitSeconds,
      );
      return { ...settled, question_id: found.id, created: false };
    }

    const made = await this.events.transact(async (tx, emit) => {
      const questionId = newId();
      const urgency = input.urgency ?? 'blocking';

      const taskId = await this.resolveTaskId(tx, input.projectId, input.taskId ?? null);
      const specId = await this.resolveSpecId(tx, input.projectId, input.specId ?? null);
      const findingId = await this.resolveFindingId(tx, input.projectId, input.findingId ?? null);

      await tx.execute(sql`
        INSERT INTO question (id, project_id, agent_session_id, task_id, spec_id, finding_id,
                              escalate, title, body_md, options, urgency, status)
        VALUES (${questionId}, ${input.projectId}, ${input.sessionId}, ${taskId},
                ${specId}, ${findingId},
                ${escalate}::escalate_reason,
                ${input.title}, ${input.bodyMd ?? null},
                ${JSON.stringify(input.options ?? [])}::jsonb,
                ${assertVocab([urgency], questionUrgency.enumValues, 'urgency')[0]}::question_urgency, 'open')
      `);

      // blocking 질문은 세션을 세운다 — 임의로 판단하고 진행하지 않는다(P7)
      if (urgency === 'blocking') {
        await tx.execute(sql`
          UPDATE agent_session SET state = 'awaiting_input'
           WHERE id = ${input.sessionId} AND state IN ('pending', 'active')
        `);
      }

      await emit({
        type: NERV_EVENT.QUESTION_CREATED,
        projectId: input.projectId,
        subjectType: 'question',
        subjectId: questionId,
        actorSessionId: input.sessionId,
        isAgent: true,
        payload: { urgency, blocking: urgency === 'blocking', escalate: input.escalate ?? null },
      });

      return {
        question_id: questionId,
        status: 'open',
        answer_key: null,
        answer_md: null,
        answered_by: null,
        answered_at: null,
        created: true,
      };
    });

    // 만들자마자 기다릴 수도 있다 — blocking 질문에서는 그것이 자연스러운 흐름이다
    const settled = await this.waitForAnswer(
      made.question_id,
      {
        status: made.status,
        answer_key: made.answer_key,
        answer_md: made.answer_md,
        answered_by: made.answered_by,
        answered_at: made.answered_at,
      },
      input.waitSeconds,
    );
    return { ...made, ...settled };
  }

  /**
   * 답이 올 때까지 **이 요청 안에서** 기다린다(long-poll).
   *
   * 에이전트에게는 서버 push 채널이 없다(Codex 에 channel capability 가 없다) — 그래서
   * 기다리는 방법이 재호출뿐이면 에이전트는 자기만의 폴링 루프를 만들게 되고, 그 루프는
   * 매번 다르게 구현된다. 상한을 두는 이유는 요청 하나가 영원히 붙잡혀 있으면 안 되기
   * 때문이고, 상한값을 하트비트 주기와 같은 60초로 두어 **에이전트의 리듬과 맞춘다**.
   */
  private async waitForAnswer(
    questionId: string,
    current: Pick<
      QuestionResult,
      'status' | 'answer_key' | 'answer_md' | 'answered_by' | 'answered_at'
    >,
    seconds: number | undefined,
  ): Promise<
    Pick<QuestionResult, 'status' | 'answer_key' | 'answer_md' | 'answered_by' | 'answered_at'>
  > {
    const budget = Math.min(Math.max(Math.floor(seconds ?? 0), 0), MAX_WAIT_SECONDS);
    // 이미 답이 있으면 기다릴 것이 없다 — 부른 쪽이 들고 온 값이 그대로 답이다
    if (budget === 0 || current.status !== 'open') return current;

    let status: string = current.status;
    let answerKey = current.answer_key;
    let answerMd = current.answer_md;
    let answeredBy = current.answered_by;
    let answeredAt = current.answered_at;
    for (let waited = 0; status === 'open' && waited < budget; waited += 1) {
      await new Promise((resolve) => setTimeout(resolve, 1000));
      const { rows } = await this.db.execute<{
        status: string;
        answer_key: string | null;
        answer_md: string | null;
        answered_by: string | null;
        answered_at: string | null;
      }>(sql`
        SELECT q.status::text AS status, q.answer_key, q.answer_md,
               u.display_name AS answered_by, q.answered_at::text AS answered_at
          FROM question q
     LEFT JOIN "user" u ON u.id = q.answered_by_user_id
         WHERE q.id = ${questionId}
      `);
      const row = rows[0];
      if (row === undefined) break;
      status = row.status;
      answerKey = row.answer_key;
      answerMd = row.answer_md;
      answeredBy = row.answered_by;
      answeredAt = row.answered_at;
    }
    return {
      status,
      answer_key: answerKey,
      answer_md: answerMd,
      answered_by: answeredBy,
      answered_at: answeredAt,
    };
  }

  /** 출처의 Task — 키든 UUID 든(§1.4b). 못 찾으면 조용히 버리지 않고 말한다 */
  private async resolveTaskId(
    tx: Tx,
    projectId: string,
    ref: string | null,
  ): Promise<string | null> {
    return this.resolveRef(tx, projectId, ref, 'task', 'task');
  }

  private async resolveSpecId(
    tx: Tx,
    projectId: string,
    ref: string | null,
  ): Promise<string | null> {
    return this.resolveRef(tx, projectId, ref, 'spec', 'spec');
  }

  /** Finding 은 고정 ID가 없다 — UUID 로만 가리킨다(리뷰 센터도 짧은 id 를 보여줄 뿐이다) */
  private async resolveFindingId(
    tx: Tx,
    projectId: string,
    ref: string | null,
  ): Promise<string | null> {
    const parsed = entityRef(ref);
    if (parsed.id === null && parsed.key === null) return null;
    if (parsed.id === null) {
      throw new NervError(
        NERV_ERROR.PRECONDITION,
        msg('error.question.context_not_found', { field: 'context.finding_id' }),
        { kind: 'not_found', field: 'context.finding_id', value: ref },
      );
    }
    // `finding` 은 **자기 project_id 를 갖는다** — 라운드를 넘어 유지되는 레코드라
    // 특정 review_session 에 매이지 않는다(그 관계는 `finding_occurrence` 다).
    // 예전 질의는 없는 컬럼(`f.review_session_id`)을 조인해 **언제나 DB 오류**였다:
    // 발견을 근거로 질문을 올리는 경로가 통째로 500 이었다는 뜻이다.
    const { rows } = await tx.execute<{ id: string }>(
      sql`SELECT id FROM finding WHERE id = ${parsed.id} AND project_id = ${projectId}`,
    );
    const id = rows[0]?.id;
    if (id === undefined) {
      throw new NervError(
        NERV_ERROR.PRECONDITION,
        msg('error.question.context_not_found', { field: 'context.finding_id' }),
        { kind: 'not_found', field: 'context.finding_id', value: ref },
      );
    }
    return id;
  }

  private async resolveRef(
    tx: Tx,
    projectId: string,
    ref: string | null,
    table: 'task' | 'spec',
    field: string,
  ): Promise<string | null> {
    const parsed = entityRef(ref);
    if (parsed.id === null && parsed.key === null) return null;
    const match = parsed.id !== null ? sql`id = ${parsed.id}` : sql`key = ${parsed.key ?? ''}`;
    const source = table === 'task' ? sql`task` : sql`spec`;
    const { rows } = await tx.execute<{ id: string }>(
      sql`SELECT id FROM ${source} WHERE project_id = ${projectId} AND ${match}`,
    );
    const id = rows[0]?.id;
    if (id === undefined) {
      throw new NervError(
        NERV_ERROR.PRECONDITION,
        msg('error.question.context_not_found', { field: `context.${field}_id` }),
        { kind: 'not_found', field: `context.${field}_id`, value: ref },
      );
    }
    return id;
  }

  /**
   * EP-QST-03 취소 — **사람과 그 질문을 만든 세션 둘 다** 할 수 있다
   * (2026-09-05 · 사람 결정 · REQ-API-109).
   *
   * `cancelled` 는 열거에 있었는데 **만드는 경로가 없어** 아무도 쓸 수 없는 값이었다.
   * 필요한 자리는 둘이다: 사람이 "이건 물을 일이 아니었다" 고 판단할 때, 그리고
   * **세션이 스스로 답을 찾았을 때**. 후자를 막으면 답이 필요 없어진 질문이 수신함에
   * 영원히 남고, 사람은 그것을 처리해야 한다 — 물어본 쪽만이 그 사실을 안다.
   *
   * 취소는 **열린 질문에만** 걸린다. 이미 답이 달렸으면 그 답이 사실이므로 되돌리지
   * 않는다(`not_open`).
   */
  async cancel(input: {
    projectId: string;
    questionId: string;
    userId: string;
    /** 부른 주체가 에이전트 세션이면 그 id — 사람이면 `null` */
    sessionId?: string | null;
    isAgent?: boolean;
  }): Promise<{ status: string; session_id: string }> {
    return this.events.transact(async (tx, emit) => {
      const { rows: found } = await tx.execute<{ agent_session_id: string; status: string }>(sql`
        SELECT agent_session_id, status::text AS status FROM question
         WHERE id = ${input.questionId} AND project_id = ${input.projectId}
         FOR UPDATE
      `);
      const current = found[0];
      if (current === undefined || current.status !== 'open') {
        throw new NervError(NERV_ERROR.PRECONDITION, msg('error.question.not_open'), {
          kind: 'not_open',
          ...(current === undefined ? {} : { status: current.status }),
        });
      }

      // **판정은 여기 한 곳이다**(D-05). 에이전트가 부른 것이면 자기가 만든 질문만
      // 취소할 수 있다 — 남의 질문을 내리는 것은 사람의 몫이다.
      if (input.isAgent === true && current.agent_session_id !== (input.sessionId ?? '')) {
        throw new NervError(NERV_ERROR.FORBIDDEN, msg('error.question.not_owner'), {
          kind: 'not_owner',
        });
      }

      await tx.execute(sql`
        UPDATE question SET status = 'cancelled', answered_at = now()
         WHERE id = ${input.questionId}
      `);

      // 답을 기다리느라 멈춰 있던 세션을 깨운다 — 답이 오지 않을 것이 확정됐다
      await tx.execute(sql`
        UPDATE agent_session SET state = 'active'
         WHERE id = ${current.agent_session_id} AND state = 'awaiting_input'
      `);

      await closeRequestNotifications(tx, 'question', input.questionId);

      await emit({
        type: NERV_EVENT.QUESTION_CANCELLED,
        projectId: input.projectId,
        subjectType: 'question',
        subjectId: input.questionId,
        actorUserId: input.userId,
        actorSessionId: input.sessionId ?? null,
        isAgent: input.isAgent ?? false,
      });

      return { status: 'cancelled', session_id: current.agent_session_id };
    });
  }

  /**
   * EP-QST-02 답변 — **사람이 한다. 판정은 여기다**(D-05 · REQ-API-123). 답변이 들어오면
   * 세션을 다시 깨우고, 그 답은 다음 하트비트 응답의 pending 으로도 전달된다(역채널 —
   * agent-integration §2.4).
   *
   * 권한 문턱(`spec:read`)은 모든 PAT 가 가진 값이라 에이전트를 거르지 못한다 — 질문에
   * 답하는 것은 사람 개입 게이트 그 자체이고(P7), 자기 질문에 자기가 답하면 그 게이트가
   * 없는 것과 같다. `cancel()` 과 마찬가지로 주체를 받아 여기서 가른다.
   *
   * **세션에서 사람이 고른 답**(2026-12-24 사람 결정 · REQ-API-363)만 예외다. `viaSessionId` 는 MCP 도구
   * (`nerv_question_answer` · A3 · 옵트인 권한 `question:answer`)만 넘기고, 그때는 고른 선택지가 질문의 선택지와
   * 글자까지 같아야 한다 — 에이전트가 옮기며 고쳐 쓴 답은 사람이 고른 답이 아니다.
   */
  async answer(input: {
    projectId: string;
    questionId: string;
    userId: string;
    actor: Actor;
    answerKey?: string | null;
    answerMd?: string | null;
    /** 이 답을 전한 에이전트 세션 — 물어본 세션과 다를 수 있다 */
    viaSessionId?: string | null;
  }): Promise<{ status: string; session_id: string }> {
    const viaSessionId = input.viaSessionId ?? null;
    if (viaSessionId === null) assertHuman(input.actor, 'inbox_decide', '/inbox');
    return this.events.transact(async (tx, emit) => {
      if (viaSessionId !== null) await this.assertRelayedAnswer(tx, input);
      const { rows } = await tx.execute<{ agent_session_id: string; status: string }>(sql`
        UPDATE question
           SET status = 'answered', answer_key = ${input.answerKey ?? null},
               answer_md = ${input.answerMd ?? null},
               answered_by_user_id = ${input.userId}, answered_at = now()
         WHERE id = ${input.questionId} AND project_id = ${input.projectId} AND status = 'open'
        RETURNING agent_session_id, status::text AS status
      `);
      const question = rows[0];
      if (question === undefined) {
        throw new NervError(NERV_ERROR.PRECONDITION, msg('error.question.not_open'), {
          kind: 'not_open',
        });
      }

      // 세션을 깨운다 — awaiting_input 이었던 것만
      await tx.execute(sql`
        UPDATE agent_session SET state = 'active'
         WHERE id = ${question.agent_session_id} AND state = 'awaiting_input'
      `);

      await closeRequestNotifications(tx, 'question', input.questionId);

      await emit({
        type: NERV_EVENT.QUESTION_ANSWERED,
        projectId: input.projectId,
        subjectType: 'question',
        subjectId: input.questionId,
        actorUserId: input.userId,
        actorSessionId: viaSessionId,
        isAgent: input.actor.isAgent,
        ...(viaSessionId === null ? {} : { payload: { via: 'agent_session' } }),
      });

      return { status: 'answered', session_id: question.agent_session_id };
    });
  }

  /** 세션이 전한 답의 모양 — 비어 있지 않고, 고른 것이면 그 질문의 선택지 그대로다(REQ-API-363) */
  private async assertRelayedAnswer(
    tx: Tx,
    input: {
      projectId: string;
      questionId: string;
      answerKey?: string | null;
      answerMd?: string | null;
    },
  ): Promise<void> {
    if (!/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(input.questionId)) {
      throw new NervError(NERV_ERROR.PRECONDITION, msg('error.question.not_open'), {
        kind: 'not_open',
      });
    }
    if (input.answerKey == null) {
      if ((input.answerMd ?? '').trim() !== '') return;
      throw new NervError(NERV_ERROR.PRECONDITION, msg('error.question.answer_required'), {
        kind: 'answer_required',
      });
    }
    const { rows } = await tx.execute<{ options: unknown }>(sql`
      SELECT options FROM question
       WHERE id = ${input.questionId} AND project_id = ${input.projectId}
    `);
    // 없는 질문은 아래 UPDATE 가 `not_open` 으로 거절한다
    if (rows[0] === undefined) return;
    const options = Array.isArray(rows[0].options) ? (rows[0].options as unknown[]) : [];
    if (!options.includes(input.answerKey)) {
      throw new NervError(NERV_ERROR.PRECONDITION, msg('error.question.unknown_option'), {
        kind: 'unknown_option',
        options,
      });
    }
  }

  /**
   * 하트비트 역채널에 실을 pending 목록 — 답변된 질문·지시.
   * **서버 → 세션 방향의 유일한 보장된 채널**이라(§2.4) 여기 실리지 않으면 에이전트는 모른다.
   */
  async pendingFor(sessionId: string): Promise<Record<string, unknown>[]> {
    const { rows } = await this.db.execute<Record<string, unknown>>(sql`
      SELECT 'question_answered' AS kind, q.id AS question_id, q.title,
             q.answer_key, q.answer_md, q.answered_at::text AS answered_at,
             u.display_name AS answered_by
        FROM question q
   LEFT JOIN "user" u ON u.id = q.answered_by_user_id
       WHERE q.agent_session_id = ${sessionId} AND q.status = 'answered'
         AND q.answered_at > now() - interval '1 hour'
       ORDER BY q.answered_at DESC LIMIT 10
    `);

    // **사람 → 에이전트 역채널의 둘째 종류**(2026-08-30 · REQ-API-058).
    //
    // 예전에는 이 채널에 질문 답변 하나뿐이었다. 그래서 사람이 리뷰 발견에 무엇을 적든
    // **지적한 에이전트는 영영 듣지 못했다** — 피드백이 플랫폼에 기록만 되고 멈췄다.
    // 내가 올린 발견에 달린 말이 여기로 온다: 라우팅의 근거는 `review_session` 이 그
    // 세션을 기억한다는 사실이다.
    const { rows: comments } = await this.db.execute<Record<string, unknown>>(sql`
      SELECT 'finding_commented' AS kind, c.finding_id, f.title, c.body_md,
             c.created_at::text AS commented_at, u.display_name AS author_name,
             f.status::text AS finding_status
        FROM finding_comment c
        JOIN finding f ON f.id = c.finding_id
        JOIN review_session rs ON rs.id = f.last_session_id
        JOIN "user" u ON u.id = c.author_user_id
       WHERE rs.agent_session_id = ${sessionId}
         -- 내가 쓴 코멘트가 나에게 돌아오지 않는다
         AND (c.author_session_id IS NULL OR c.author_session_id <> ${sessionId})
         AND c.created_at > now() - interval '1 hour'
       ORDER BY c.created_at DESC LIMIT 10
    `);
    return [...rows, ...comments];
  }
}
