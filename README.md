# MemoLens AI (`v1.0.4`)

카메라가 없는 **MemoMind One** 스마트 글래스의 장점(프라이버시·편안함)을 지키면서, **스마트폰으로 찍은 메뉴판·안내판·사물 사진을 AI로 분석해 안경 화면(600×350 GRAY_4)에 한글 카드로 띄우는** 사진 전용 웹 플러그인입니다.

![MemoLens AI 대기 홈 및 분석 완료 화면](docs/preview-home.png)

![MemoLens AI 스마트 자동 레이아웃 3종 비교](docs/preview-layouts.png)

## 주요 특징

- **맥북 / 중계 서버 불필요:** `Google Gemini` (`gemini-2.5-flash` 기본) 직접 연결 → 해외 어디서나 작동
- **개인 API 키 안전 구조:** 저장소 및 `.mmpkg` 패키지에는 API 키가 **0바이트**도 들어 있지 않습니다. 사용자가 직접 입력한 키는 폰 비공개 저장소(`gm.storage`)에만 보관됩니다.
- **무료 티어로 시작 가능:** [Google AI Studio](https://aistudio.google.com/apikey)에서 카드 등록 없이 무료 API 키를 발급받아 하루 수십 번 수준의 일상 메뉴판·안내판 분석을 부담 없이 사용할 수 있습니다. *(정확한 무료 한도는 계정별 AI Studio 대시보드 기준)*
- **원터치 자동 분석:** 사진만 고르면 AI가 메뉴판·안내판·사물을 스스로 구분해 정리합니다.
- **호칭·말투 자유 설정:** `설정` 탭에서 호칭(빈칸 / 닉네임 등)과 말투(정중한 존댓말 / 간결한 요약체 / 친근한 반말)를 자유롭게 선택할 수 있습니다.
- **사진 기억 (10분):** 방금 올린 사진에 대한 추가 질문을 이어서 할 수 있습니다.
- **스마트 자동 레이아웃 (600×350 GRAY_4, 한글 깨짐 방지):**
  - 폰 Canvas에서 한글 카드를 그린 뒤 **600×175 2타일 LZ4 압축**으로 전송
  - `ctx.measureText` 실제 픽셀 폭 정밀 줄바꿈으로 가로 전체(`552px`) 활용
  - **세로 사진:** 왼쪽 세로형 큰 썸네일(`124×176`) + 오른쪽 본문
  - **가로 사진 + 짧은 글(≤3p):** 큰 가로형 썸네일(`148×100`) + 아래 풀폭
  - **가로 사진 + 긴 글(≥4p):** 컴팩트 썸네일(`96×68`) + 가로 전체 풀폭 + 페이지 점(`● ○`)
- **안경 물리 조작:** 버튼 `1회` = 다음 · `2회` = 이전(또는 초기화) · `길게` = 처음 · 고개 `좌/우` = 페이지 이동

## 설치 및 사용법

1. [**Releases**](https://github.com/TedChang-Lim/memolens-ai/releases)에서 최신 **`memolens-ai-1.0.4.mmpkg`**를 내려받습니다.
2. **MemoMind Plugin Studio**에서 `.mmpkg` 선택 *(안경 플러그인은 기본 `GM Web Bridge v2` 사용)*
3. QR 코드를 MemoMind 앱으로 스캔해 설치합니다.
4. 앱 내 **`설정`** 탭에서 본인 **Gemini API 키** 저장 → **`연결 테스트`** 확인 후 사용합니다.

## 알려진 SDK 제약

- 현재 Android MemoMind 앱 WebView에서 HTML 직접 촬영(`<input type="file" capture="environment">`)과 반복 오디오 캡처(`audio.capture`) 제약이 있어, 안정적인 **`사진 고르기(files.pick)` 전용**으로 경량화했습니다.

## 라이선스 및 출처 안내

- 본 플러그인에 포함된 `vendor/gm-plugin-web-sdk.esm.js` 및 `lz4.js` 어댑터는 공식 [memomind-open/plugin-open-platform](https://github.com/memomind-open/plugin-open-platform)에서 배포된 구성 요소를 사용하며, [**MemoMind Open Platform Terms**](https://open-platform.memo-mind.com/terms)를 따릅니다.
- 그 외 플러그인 코드는 학습·공유 목적으로 공개되며, 버그 제보나 개선 아이디어는 Issues로 편하게 남겨주세요.
