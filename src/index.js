export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;

    // CORS headers
    const corsHeaders = {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type, X-Admin-Key"
    };

    if (request.method === "OPTIONS") {
      return new Response(null, { headers: corsHeaders });
    }

    try {
      // 1. 教室データの初期化・取得・同期（先生側）
      if (path === "/api/classroom/sync" && request.method === "POST") {
        const body = await request.json();
        const { classroomId, adminKey, state } = body;

        if (!classroomId || !adminKey || !state) {
          return jsonResponse({ error: "必須パラメータが不足しています" }, 400, corsHeaders);
        }

        if (!env.DB) {
          return jsonResponse({ ok: true, mode: "local-only" }, 200, corsHeaders);
        }

        const now = new Date().toISOString();
        const existing = await env.DB.prepare(
          "SELECT id, admin_key, is_pro, license_key, state_json FROM classrooms WHERE id = ?"
        ).bind(classroomId).first();

        if (existing && existing.admin_key !== adminKey) {
          return jsonResponse({ error: "管理キーが一致しません" }, 403, corsHeaders);
        }

        // 保護者からの未反映リクエストがある場合はマージ
        let mergedState = state;
        if (existing && existing.state_json) {
          try {
            const serverState = JSON.parse(existing.state_json);
            if (Array.isArray(serverState.guardianRequests)) {
              const localIds = new Set((state.guardianRequests || []).map(r => r.id));
              const newFromGuardian = serverState.guardianRequests.filter(r => !localIds.has(r.id));
              if (newFromGuardian.length > 0) {
                mergedState = {
                  ...state,
                  guardianRequests: [...newFromGuardian, ...(state.guardianRequests || [])]
                };
              }
            }
            if (existing.is_pro === 1) {
              mergedState.isPro = true;
              mergedState.licenseKey = existing.license_key || state.licenseKey;
            }
          } catch (_) {}
        }

        const isProFlag = mergedState.isPro ? 1 : 0;
        const licenseKey = mergedState.licenseKey || "";
        const profile = mergedState.profile || {};

        await env.DB.prepare(`
          INSERT INTO classrooms (
            id, admin_key, name, teacher_name, phone, address, invoice_no, bank_info,
            cancel_hours, ticket_valid_days, monthly_ticket_limit, annual_target_lessons,
            is_pro, license_key, state_json, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(id) DO UPDATE SET
            name = excluded.name,
            teacher_name = excluded.teacher_name,
            phone = excluded.phone,
            address = excluded.address,
            invoice_no = excluded.invoice_no,
            bank_info = excluded.bank_info,
            cancel_hours = excluded.cancel_hours,
            ticket_valid_days = excluded.ticket_valid_days,
            monthly_ticket_limit = excluded.monthly_ticket_limit,
            annual_target_lessons = excluded.annual_target_lessons,
            is_pro = excluded.is_pro,
            license_key = excluded.license_key,
            state_json = excluded.state_json,
            updated_at = excluded.updated_at
        `).bind(
          classroomId,
          adminKey,
          profile.classroomName || "コマノート教室",
          profile.teacherName || "",
          profile.phone || "",
          profile.address || "",
          profile.invoiceNo || "",
          profile.bankInfo || "",
          Number(profile.cancelHours ?? 3),
          Number(profile.ticketValidDays ?? 60),
          Number(profile.monthlyTicketLimit ?? 2),
          Number(profile.annualTargetLessons ?? 42),
          isProFlag,
          licenseKey,
          JSON.stringify(mergedState),
          now
        ).run();

        // 保護者専用URLトークンのインデックス更新
        const students = Array.isArray(mergedState.students) ? mergedState.students : [];
        await env.DB.prepare("DELETE FROM guardian_links WHERE classroom_id = ?").bind(classroomId).run();

        const seenTokens = new Set();
        for (const st of students) {
          if (st.portalToken && !seenTokens.has(st.portalToken)) {
            seenTokens.add(st.portalToken);
            const famKey = st.familyGroup || st.id;
            const pin = st.portalPin || "1234";
            await env.DB.prepare(
              "INSERT INTO guardian_links (token, classroom_id, family_key, pin, updated_at) VALUES (?, ?, ?, ?, ?)"
            ).bind(st.portalToken, classroomId, famKey, pin, now).run();
          }
        }

        return jsonResponse({ ok: true, state: mergedState, updatedAt: now }, 200, corsHeaders);
      }

      // 2. 先生側：既存教室の読み込み（別端末復元・最新リクエスト取得）
      if (path === "/api/classroom/load" && request.method === "POST") {
        const { classroomId, adminKey } = await request.json();
        if (!env.DB) {
          return jsonResponse({ error: "DB未接続" }, 400, corsHeaders);
        }
        const row = await env.DB.prepare(
          "SELECT admin_key, state_json, updated_at FROM classrooms WHERE id = ?"
        ).bind(classroomId).first();

        if (!row) {
          return jsonResponse({ error: "教室データが見つかりません" }, 404, corsHeaders);
        }
        if (row.admin_key !== adminKey) {
          return jsonResponse({ error: "管理キーが正しくありません" }, 403, corsHeaders);
        }
        return jsonResponse({
          ok: true,
          state: JSON.parse(row.state_json),
          updatedAt: row.updated_at
        }, 200, corsHeaders);
      }

      // 3. 買い切りPROライセンスキー検証
      if (path === "/api/license/verify" && request.method === "POST") {
        const { licenseKey } = await request.json();
        const key = String(licenseKey || "").trim().toUpperCase();
        const masterKeys = String(env.MASTER_PRO_KEYS || "")
          .split(",")
          .map(s => s.trim().toUpperCase())
          .filter(Boolean);
        const prefix = String(env.PRO_LICENSE_PREFIX || "KN-PRO-").toUpperCase();

        const isValid =
          masterKeys.includes(key) ||
          (key.startsWith(prefix) && key.length >= prefix.length + 6);

        if (!isValid) {
          return jsonResponse({ ok: false, error: "ライセンスキーが無効です。形式をご確認ください。" }, 400, corsHeaders);
        }
        return jsonResponse({ ok: true, licenseKey: key }, 200, corsHeaders);
      }

      // 4. 保護者専用ポータル：データ取得（PIN認証つき）
      if (path === "/api/portal/view" && request.method === "POST") {
        const { token, pin } = await request.json();
        if (!env.DB) {
          return jsonResponse({ error: "クラウド同期が未設定です" }, 400, corsHeaders);
        }

        const link = await env.DB.prepare(
          "SELECT classroom_id, family_key, pin FROM guardian_links WHERE token = ?"
        ).bind(String(token || "")).first();

        if (!link) {
          return jsonResponse({ error: "専用リンクが見つかりません。教室の先生にお問い合わせください。" }, 404, corsHeaders);
        }
        if (String(link.pin) !== String(pin || "").trim()) {
          return jsonResponse({ error: "暗証番号（4桁PIN）が一致しません" }, 403, corsHeaders);
        }

        const room = await env.DB.prepare(
          "SELECT state_json FROM classrooms WHERE id = ?"
        ).bind(link.classroom_id).first();

        if (!room) {
          return jsonResponse({ error: "教室情報が見つかりません" }, 404, corsHeaders);
        }

        const fullState = JSON.parse(room.state_json);
        const allStudents = fullState.students || [];
        const targetStudent = allStudents.find(s => s.portalToken === token);
        const familyGroup = targetStudent?.familyGroup || link.family_key;

        // 同じ家族グループ（兄弟）の生徒のみ抽出（非公開メモは除外）
        const familyStudents = allStudents
          .filter(s => (s.familyGroup && s.familyGroup === familyGroup) || s.portalToken === token)
          .map(s => ({
            id: s.id,
            name: s.name,
            kana: s.kana,
            grade: s.grade,
            course: s.course,
            monthlyFee: s.monthlyFee,
            collectionDay: s.collectionDay,
            bagDistributeDay: s.bagDistributeDay,
            paymentMethod: s.paymentMethod,
            tickets: s.tickets || [],
            stampCount: s.stampCount || 0,
            annualAttended: s.annualAttended || 0,
            status: s.status
          }));

        const studentIds = new Set(familyStudents.map(s => s.id));

        const lessons = (fullState.lessons || []).filter(l => studentIds.has(l.studentId));
        const openSlots = (fullState.openSlots || []).filter(slot => !slot.bookedBy);
        const billings = (fullState.billings || []).filter(b => studentIds.has(b.studentId));
        const notes = (fullState.notes || []).filter(n => studentIds.has(n.studentId) && n.shareWithGuardian);
        const announcements = fullState.announcements || [];
        const requests = (fullState.guardianRequests || []).filter(r => studentIds.has(r.studentId));

        return jsonResponse({
          ok: true,
          classroom: {
            classroomName: fullState.profile?.classroomName || "コマノート教室",
            teacherName: fullState.profile?.teacherName || "",
            phone: fullState.profile?.phone || "",
            cancelHours: fullState.profile?.cancelHours ?? 3,
            annualTargetLessons: fullState.profile?.annualTargetLessons ?? 42
          },
          students: familyStudents,
          lessons,
          openSlots,
          billings,
          notes,
          announcements,
          requests
        }, 200, corsHeaders);
      }

      // 5. 保護者専用ポータル：欠席連絡・振替リクエスト送信
      if (path === "/api/portal/request" && request.method === "POST") {
        const { token, pin, studentId, lessonId, type, preferredSlotId, preferredText, reason } = await request.json();
        if (!env.DB) {
          return jsonResponse({ error: "クラウド同期が未設定です" }, 400, corsHeaders);
        }

        const link = await env.DB.prepare(
          "SELECT classroom_id, pin FROM guardian_links WHERE token = ?"
        ).bind(String(token || "")).first();

        if (!link || String(link.pin) !== String(pin || "").trim()) {
          return jsonResponse({ error: "認証に失敗しました" }, 403, corsHeaders);
        }

        const room = await env.DB.prepare(
          "SELECT state_json FROM classrooms WHERE id = ?"
        ).bind(link.classroom_id).first();

        if (!room) {
          return jsonResponse({ error: "教室情報が見つかりません" }, 404, corsHeaders);
        }

        const fullState = JSON.parse(room.state_json);
        const student = (fullState.students || []).find(s => s.id === studentId);
        const lesson = (fullState.lessons || []).find(l => l.id === lessonId);
        const slot = (fullState.openSlots || []).find(s => s.id === preferredSlotId);

        const newReq = {
          id: "req_" + Date.now() + "_" + Math.random().toString(36).slice(2, 6),
          studentId,
          studentName: student?.name || "生徒",
          lessonId: lessonId || "",
          lessonDate: lesson ? `${lesson.date} ${lesson.startTime}` : "",
          type: type || "absence_and_makeup",
          preferredSlotId: preferredSlotId || "",
          preferredSlotLabel: slot ? `${slot.date} ${slot.startTime}〜${slot.endTime}` : (preferredText || "先生と相談希望"),
          reason: String(reason || "").slice(0, 300),
          status: "pending",
          createdAt: new Date().toISOString()
        };

        fullState.guardianRequests = [newReq, ...(fullState.guardianRequests || [])];

        await env.DB.prepare(
          "UPDATE classrooms SET state_json = ?, updated_at = ? WHERE id = ?"
        ).bind(JSON.stringify(fullState), new Date().toISOString(), link.classroom_id).run();

        return jsonResponse({ ok: true, request: newReq }, 200, corsHeaders);
      }

      // 静的アセット配信（SPAフォールバック）
      if (env.ASSETS) {
        const assetRes = await env.ASSETS.fetch(request);
        if (assetRes.status !== 404) {
          return assetRes;
        }
        return env.ASSETS.fetch(new Request(new URL("/index.html", request.url), request));
      }

      return new Response("Not Found", { status: 404 });
    } catch (err) {
      return jsonResponse({ error: err.message || "サーバーエラーが発生しました" }, 500, corsHeaders);
    }
  }
};

function jsonResponse(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      ...extraHeaders
    }
  });
}
