# 설치기 화면 ↔ 서버 API v2 (T11 서버 · T12 화면 공용 계약)

서버 `installer/server.mjs`(127.0.0.1:3460)와 화면 `installer/ui/index.html`이 함께 따르는 계약. 한쪽만 바꾸지 않는다. 모든 응답은 JSON, 실패는 `{ ok:false, code, message }`(message는 사용자에게 보일 한국어 한 문장).

## 단계(step) 이름
`precheck → locate → choice → structure → summary → setup → online → done` (+ 업데이트 모드 `auto`, 1.x 영수증 거부 `reinstall-required`).

## 조회
- `GET /api/state` → `{ ok, name:"iris-installer", version, step, packageVersion, precheck, soul:{ root, mode }, choice, decisions, setup, online, report }`
  - `soul.mode`: `"empty"`(없거나 빈 폴더) · `"iris"`(v2 영수증 있는 IRIS) · `"iris-legacy"`(1.x 영수증 — 자료 보존 이어 설치) · `"foreign"`(IRIS가 아닌 자료 — 막음)
  - `precheck`: T10 결과 형태 `{ blockers:[{id,message}], warnings:[{id,message}], info:{}, recorded:{} }`
  - `choice`: `{ subscriptions:["claude"|"chatgpt"…], leadAgent }`
  - `decisions`: `POST /api/structure`가 저장한 것(아래). `POST /api/summary/confirm` 이 참/거짓을 받았으면 `checkin` 칸이 더해진다(아래 — 없으면 "알리지 않음")
  - `setup`: `{ stage, stages:[{ id, status:"pending"|"running"|"done"|"skipped"|"failed", code, detail }], percent, current, error }` — 9단계 id = `unpack, env, skeleton, structure, venv, adapters, relay, ontology, checks`; `unpack`은 `sub:{ part, done, total }` 하위 진행 포함
  - `online`: `{ stage, net:{ ok, blocked:[host…] }, claude:{ state:"skipped"|"pending"|"downloading"|"done"|"failed", source:"claude.ai"|"npm", code }, documentSkills:{ state:"skipped"|"downloading"|"done"|"pending", code }, logins:{ claude:{ state, cli, relay, reason }, chatgpt:{…} }, relay:{ state, accounts } }` — `logins.*.state`: `not-needed`|`waiting`|`cli-done`|`done`|`failed`; `reason`: `window-closed`|`page-blocked`|`import-failed`; `stage` 는 `net → claude → document-skills → login → relay`
  - `documentSkills`: 허가서상 꾸러미에 못 싣는 클로드 플러그인 하나(설계-v2 13절). Claude 구독을 고른 설치에서만 `claude` 다음에 받고, 못 받아도 설치는 멈추지 않는다(`pending` + 완료 보고의 「남은 일」).
  - `report`: `{ markdownPath, handoffPath, pendingCapabilities:[…] }` (done 단계에서만)
  - `locks`(2.0.67): `{ antigravity:"locked"|"open" }` — 화면 잠금. 판정 = `installer/lib/agylock.mjs` 한 곳(기본값 `locked`, 그 설치 폴더의 `_agent\setup\iris-keys.json` 의 `"antigravity"` 가 **정확히 `"open"`** 일 때만 `open` — IRIS 창 · 대시보드와 같은 규칙). 서버가 뜰 때 한 번 읽어 그 실행이 끝날 때까지 쓴다. **응답에만 실린다** — 상태 파일 · 영수증 · 인수 문서에는 적지 않고, 설치기는 열쇠 파일을 만들지도 고치지도 않는다. 2.0.67 에서 이 값이 바꾸는 것은 잠긴 줄의 설명 한 줄뿐이다(받기 장치가 없는 판 — `open` 인 PC 에서도 Antigravity 는 고를 수 없다). **2026-12-16 사용자 결정으로 기본값이 `open` 이 되었다**(모든 사용자에게 열림 — 이때는 열쇠 파일을 읽지 않고 응답은 늘 `open` 이다). 위의 열쇠 규칙은 기본값을 `locked` 로 되돌린 판의 동작으로 남아 있다. 이 값이 바꾸는 것은 그 줄의 꼬리표와 설명이다(`open` = 「설치 뒤 연결」 + 따로 설치하면 IRIS 창에서 계정을 연결한다는 안내 / `locked` = 「곧 열립니다」). 어느 쪽이든 Antigravity 는 고를 수 없다.

## 단계 진행
- `POST /api/precheck` → `{ ok, result:<precheck 형태>, canProceed }` (blockers 0이면 canProceed)
- `POST /api/locate` → `{ ok, root, mode, message }` (`mode:"foreign"`이면 ok:false, message = "이 폴더에 IRIS가 아닌 자료가 있습니다…")
- `POST /api/choice` 본문 `{ subscriptions:[…] }` → `{ ok, leadAgent, structure:"interview" }` (빈 배열 → ok:false). **2.0.35(2026-09-21 사용자 결정):** 설치기는 폴더 구조를 묻지 않는다 — 이 창구가 `decisions.json` 을 `{ interview:true, nodes:[] }` 로 스스로 적고 `step` 을 곧장 `summary` 로 옮긴다(④ 화면 생략). 설치는 IRIS 폴더(+`_`도구 폴더)만 만들고, R/D/P 는 첫 세션이 `_agent\setup\interview.md` 대본으로 인터뷰해 만든다(인수 문서 `structure.mode:"interview"`, `firstMessage` 가 대본을 가리킴). 이미 R 폴더가 있는 PC(업데이트)는 `structure.mode:"preset"` 이고 첫 인사가 바뀌지 않는다.
  - **받는 값은 `"claude"` · `"chatgpt"` 둘뿐이다.** 그 밖의 값은 걸러 낸다. 2.0.67: `subscriptions` 안의 `"antigravity"` 나 따로 온 `antigravity` 칸은 **잠금과 상관없이 버린다**(거절이 아니라 무시 — 나머지는 그것 없이 온 요청과 똑같이 처리하고 기록에 한 줄). `choice.subscriptions` 에 셋째 값이 들어가지 않는다(주도 에이전트 · 로그인 상자 · "고른 구독이 전부 로그인돼야 다음"이 그 목록에 묶여 있다). `POST /api/online/choice`(로그인 단계에서 다시 고르기)도 같다.
- `POST /api/structure` (호환 창구 — 화면은 더 부르지 않는다; 시험·연습 루트가 옛 프리셋 경로를 밟을 때만) 본문 `{ nodes:[{ id, parentId, level:"R"|"D"|"P", nameKo, nameEn|null, order }], later:boolean }` → 성공 `{ ok, decisions }` / 실패 `{ ok:false, errors:[{ nodeId, code, message }] }`
  - 서버 검증: R ≥1(later면 `R01-나(Me)` 자동), 부모 없는 자식 금지, 같은 부모 아래 nameKo 중복 금지, 윈도 금지 문자 `<>:"/\|?*`·끝 점/공백 금지, 자리표시자 이름(기타·임시·테스트·test·temp·misc) 금지, nameEn은 비울 수 있음(영문·숫자·공백·하이픈만), 번호는 서버가 같은 부모 아래 order 순으로 `01`부터 부여
  - 저장 `decisions.json`: `{ schema:1, createdAt, later, nodes:[{ …입력, code:"R01", folderName:"R01-교사(Teacher)" }], deferred:["S","T","tags", …], nameEnMissing:[folderName…] }`
- `GET /api/presets` → `installer/ui/presets.json` 내용(화면이 직접 fetch 해도 됨)
- `POST /api/summary/confirm` 본문 `{ checkin?:boolean }` → `{ ok }` (choice·decisions 둘 다 있어야 함) → step=setup
  - `checkin` = ⑤ 화면의 「하루 한 번 새 판 · 공지 확인」 체크(`sum-checkin`, 켜진 채로 시작). 참/거짓이 오면 `decisions.json` 에 `checkin` 한 칸으로 적히고(`GET /api/state` 의 `decisions.checkin` · 엔진의 `ctx.decisions.checkin`), ⑨ 마무리 단계가 그 값으로 `<설치 폴더>\_agent\checkin\told.json` = `{"told":true,"by":"installer","enabled":true|false}` 을 남긴다(`installer/setup/checkin.mjs` — IRIS 창이 읽는 알림 표시. 설치기는 아무것도 보내지 않는다).
  - **값 없이 온 요청(옛 화면 · 무인 설치)은 "켬"이 아니라 "알리지 않음"이다** — `checkin` 칸을 두지 않고(앞선 요청이 남긴 칸이 있으면 지운다) 표시 파일도 쓰지 않는다(창이 스스로 알린다). 참/거짓이 아닌 값도 값 없음과 같다. 응답 · 영수증 · 인수 문서는 이 값과 상관없이 같다.
  - 표시 파일 규칙: 이미 `told.json` 이 있으면 덮어쓰지 않는다. 다만 체크를 **끈** 설치는 그 파일의 `enabled` 만 `false` 로 고친다(다른 칸은 그대로). 같은 폴더의 `install.json` · `sent.json` · `notices.json`(창의 것)은 만들지도 고치지도 지우지도 않는다. 쓰기에 실패해도 설치는 계속된다(기록 한 줄).
- `POST /api/setup/start` → 202 `{ ok, running:true }` · `GET /api/setup/progress` → `setup` 객체 · `POST /api/setup/retry` → 실패 단계부터 재시작
- `POST /api/online/start` → 인터넷 확인·(Claude 선택 시) Claude Code + document-skills 내려받기 시작 · `GET /api/online/status` → `online` 객체 · `POST /api/online/login` 본문 `{ provider }` → 로그인 창 띄움 · `POST /api/online/login/retry` 본문 `{ provider }` · `POST /api/online/relay` → 중계기 시작·확인
- **1년 열쇠 받기(권장 카드, 2.0.66)** — 받는 것은 **IRIS 창 세션용 1년 열쇠 하나**다(IRIS 창 설정 → 계정 · 보안의 「1년 열쇠 받기」와 같은 도구 · 같은 길). 중계기 설정(계정 줄)은 쓰지 않는다. Claude 로그인이 **끝난 뒤**(`logins.claude.state:"done"` = 중계기에 계정이 들어간 뒤) 사람이 누를 때만 움직인다. 누르지 않으면 서버는 어떤 파일도 쓰지 않고(조회는 읽기만 · 기록 없음), 이 카드의 상태는 `step` · 완료 판정(`setupAllDone` · `onlineDone` · 재실행 판정)에 쓰이지 않는다.
  - `GET /api/online/longkey` → `{ ok, longKey, now }`. 같은 `longKey` 가 `GET /api/online/status` 응답에도 실린다(`online` 객체 안이 아니라 응답의 한 칸 — 상태 파일 · 영수증에는 가지 않는다).
  - `longKey` = `{ offered, state, skipped, url, startedAt, expiresAt, reason, message }`
    - `offered`: 카드를 낼 수 있는가. Claude 를 고르지 않았거나 · 로그인이 덜 끝났거나 · 낼 수 없는 PC(`reason`: `no-tool` · `no-node`)면 `false`.
    - `state`: `idle` → `starting` → `approve`(브라우저 승인 대기 — `url` = 승인 주소, 화면의 「브라우저가 열리지 않았으면 여기」 링크) → `done` · `failed`. 끝난 뒤 `url` 은 `null`. 승인 주소는 화면으로만 가고 설치 기록 · 상태 파일 · 영수증에 남지 않는다(계정 이름을 도구에 넘기지 않아 주소에 계정 귀띔 칸도 없다).
    - `expiresAt`: 열쇠 만료(밀리초). `reason`: `timeout` · `denied` · `short-lived` · `exchange-failed` · `exited` · `stopped` · `spawn-failed` · `failed` 한 낱말. `message`: 화면에 그대로 보일 한국어 한 문장(계정 이름 · 열쇠 · 도구의 원문 없음).
    - `skipped`: 「나중에」를 눌렀는가(메모리에만 — 설치기를 다시 열면 `false`).
  - `POST /api/online/longkey` → `{ ok, already?, reason?, message?, longKey }`. 동봉 node 로 설치본의 `iris-auth\longkey.mjs --timeout 300` 을 창 없이 · 딸린 프로세스로 띄운다(계정 인자 없음. 이쪽 한도 5분 남짓, 넘기면 자기가 띄운 PID 만 끝냄). 이미 돌고 있으면 새로 띄우지 않고 `already:true`. Claude 로그인이 끝나기 전이면 `ok:false, reason:"claude-login-first"`.
  - `POST /api/online/longkey/skip` → `{ ok, longKey }` — 「나중에」. 파일 · 영수증 · 기록 무변경.
  - 결과가 났을 때만 영수증 `online.logins.claude` 에 세 칸이 더해진다: `longKey`(`true` = 받음, `false` = 못 받음) · `longKeyExpiresAt` · `longKeyAt`. 이미 "받음"이 적혀 있으면 그 뒤의 실패가 그 줄을 고치지 않는다. 인수 문서가 이미 있으면 `claudeLongKey` 한 칸만 갈아 끼운다(`docs\인수문서-handoff-v2.md`).
  - 설치 창이 닫히면(서버 종료 · `POST /api/quit`) 띄워 둔 프로그램을 끝내고 아무것도 적지 않는다. 서버 프로세스가 그 길을 밟지 못하고 죽어도 프로그램은 남지 않는다(딸린 프로세스라 윈도우가 함께 끝낸다). 브라우저 탭만 닫으면 서버가 살아 있으므로 프로그램도 승인 한도(5분)까지 기다린다 — 그사이 승인하면 열쇠는 저장되고 영수증에도 적힌다.
- `GET /api/report` → `{ ok, markdown, handoff, pendingCapabilities, doctor:{ desktopShortcut, startMenuShortcut } }` · `POST /api/open-face` → Face 실행 `{ ok }` — `doctor.desktopShortcut` · `doctor.startMenuShortcut`(2.0.66): 「IRIS Doctor」 바로가기를 바탕화면 · 시작 메뉴 **각각** 답한다. 참 = 실행기 단계가 그 자리를 "만들었다 / 이 설치의 것이 이미 있어 그대로 뒀다"고 적었고 **그 기록의 파일이 지금도 있다**(기록만 믿지 않는다 — 설치 뒤에 지웠으면 거짓). 완료 화면이 이 답대로만 말한다("시작 메뉴에도 있습니다"는 둘 다 있을 때만). **2.0.69: 새 설치는 시작 메뉴에만 만든다** — `desktopShortcut` 은 옛 판(2.0.66 ~ 2.0.68)이 만든 것이 지금도 남아 있는 PC 에서만 참이다. 안내 한 줄은 시작 메뉴 것이 있으면 "윈도우 키 → IRIS Doctor", 시작 메뉴 것은 없고 바탕화면 것만 있으면 "바탕화면의 「IRIS Doctor」", 둘 다 없으면 없다. 인수 문서(`handoff`)에는 없다. 업데이트(`/api/install/events`)의 마지막 방송에는 시작 메뉴 것이 지금 있으면 `doctorStartMenu: true`(2.0.69), 바탕화면 것이 지금 있으면 `doctorShortcut: true`(2.0.66 부터의 칸 이름 그대로)가 붙는다 — 없는 쪽의 칸은 싣지 않는다.
- **순서 가드**: 영혼 폴더에 쓰는 모든 POST(`/api/structure`·`/api/summary/confirm`·`/api/setup/*`·`/api/online/*`·`/api/open-face`)는 `POST /api/locate` 가 그 폴더를 받아들인 뒤에만 동작한다. 아니면 409 `{ ok:false, reason:"no_soul"|"no_locate" }` 이고 아무것도 쓰지 않는다. `mode:"foreign"` 판정은 앞서 받은 확인을 **취소**한다.
- `POST /api/log/path` → `{ ok, path }` (화면 「로그 경로 복사」용)
- `POST /api/report/send` 본문 `{ memo?, contact?, preview? }` → 「개발자에게 신고하기」(2026-09-19). `preview:true` 면 보내지 않고 `{ ok, preview:true, id, bytes, payload }`(화면 미리 보기용); 아니면 묶음(화면 상태·`diagnostics.json`·로그 꼬리, 사용자 이름 `<user>` 가림)을 개발자 접수 양식(구글 폼, `lib/report-send.mjs REPORT_FORM_URL`)에 POST 하고 `{ ok, id, status, error, bytes, savedTo }` — 사본은 `<root>\_agent\setup\신고-<id>.json`(영혼이 없으면 설치기 로그 폴더). 순서 가드 밖(영혼이 없어도 됨). 자동 전송 없음 — 사람이 단추를 눌렀을 때만.
- **`--auto` 자가 시작(2.0.22)**: 자격이 있으면 서버가 `listen` 0.8초 뒤 스스로 `beginAuto()`(= `POST /api/auto` 와 같은 함수)를 부른다. 브라우저 탭은 진행을 보여 주는 용도일 뿐이며, 탭이 `POST /api/auto` 를 또 불러도 `202 running`. 끄기 = `IRIS_INSTALLER_AUTO_SELFSTART=0`(옵션 `autoSelfStart:false`, 시험용).
- **손 실행 업데이트 제안(2.0.22)**: 손으로 실행한 설치기가 v2 영수증(세팅·온라인 끝남, 영수증 판 < 이 zip 판) 위에 있으면 서버 시작 판정과 `POST /api/locate` 가 `step:"update"` 로 두고(`state.auto` 는 `--auto` 와 같은 자격 + `viaWizard:true`), locate 응답에 `update:{from,to}` 를 싣는다. 화면은 `card-update`(「업데이트 시작」→ `POST /api/auto` → `card-auto` 와 같은 진행). 같은 판·더 새 판이면 전처럼 `done`(완료 요약). 2026-09-19 실제 사용자 실측: "21 을 받아 실행해도 곧바로 설치 완료"의 처방.
- 업데이트 모드(`--auto`, 2.0.21): 세팅 엔진이 끝난 뒤 영수증에 온라인(계정 연결)이 끝나 있으면 중계기를 띄우고(`onlineRunner.startRelay`) 같은 재측정을 한다 — 진행 방송 `part:"relay-recheck"`(96~97%), 결과는 `online.recheck` + 영수증 갈아 끼움. 업데이트는 `checks` 단계를 건너뛰므로 이것이 없으면 이미 설치된 PC 는 「업데이트」로 CA 번들을 얻지 못한다.
- `online.recheck` (2026-09-19): `POST /api/online/relay` 가 성공하면 검사 12·13(중계기 경유)을 다시 재어 `{ at, items:[{id,num,label,status,detail}], error? }` 로 싣고, 영수증 `setup.checks.recorded.items` 의 같은 id 를 갈아 끼운다(신규 설치의 ⑥ 시점 "대기"가 ⑦ 뒤 "통과"로 바뀌고 CA 번들이 그때 만들어진다).

## 재실행·모드
- 서버 시작 시 영수증이 있으면: `setup` 전부 done·`online` 미완 → step=`online`; 전부 done → step=`done`(요약만); `decisions.json`만 있으면 step=`summary`.
- `--resume` 인수: 위 판정을 강제 적용(Face 「설치 이어하기」가 씀).
- `--auto`(업데이터): 영수증 `schema<2` → 즉시 `{ step:"reinstall-required" }`.

## 프리셋 파일 `installer/ui/presets.json`
```json
{ "schema": 1, "presets": [
  { "id": "teacher", "label": "교사", "tree": [
    { "level":"R", "nameKo":"교사", "nameEn":"Teacher", "children":[
      { "level":"D", "nameKo":"수업", "nameEn":"Teaching", "children":[
        { "level":"P", "nameKo":"이번 학기 수업 준비", "nameEn":"Semester Prep" } ] } ] } ] }
] }
```
7종 id(차례 = 이름의 가나다순 — 2026-11-29 사용자 결정, 어느 직업도 앞세우지 않는다): `developer, teacher, business, researcher, writer, office-worker, student`. 개인 항목(실명·학교·회사) 금지.
