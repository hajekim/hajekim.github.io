---
title: Antigravity 라이선스 요금제 및 구글 클라우드 로그인·트러블슈팅 가이드
pubDatetime: 2026-06-24T00:00:00+0900
description: Antigravity의 두 가지 라이선스 체계(Google Account vs GCP Vertex AI)와 계정 로그인 방식
  및 주요 권한/GCP 조직 차단 오류 트러블슈팅 정리
categories:
- ai
tags:
- Gemini
- Antigravity
- Google Cloud
- GCP
- Vertex AI
- 트러블슈팅
- 로그인
---

> **작성일:** 2026-06-24
> **대상:** Antigravity IDE 사용자 및 관리자
> **목적:** Antigravity의 라이선스 요금 정책 및 Google Account / Google Cloud 로그인 환경 설정, 그리고 기업 환경에서 자주 발생하는 차단 오류 및 권한 트러블슈팅 해결

---

최근 구글의 에이전트 중심 IDE인 **Antigravity**를 도입해 사용하거나, 혹은 개인 단위로 연동해 사용하려 할 때 가장 먼저 마주하는 난관이 바로 **로그인 및 가격 정책(Pricing)**, 그리고 기업 Google Workspace 조직 정책으로 인한 **접근 차단 오류**입니다.

이번 포스트에서는 Antigravity가 제공하는 두 가지 가격 체계의 차이점을 명확히 짚어보고, 로그인 방식에 따른 IAM 권한 설정과 구글 클라우드 환경에서 실무적으로 빈번하게 마주치는 대표적인 트러블슈팅 3가지를 정리해 드립니다.

---

## 1. Antigravity Pricing 정책과 두 가지 선택지

현재 Antigravity에서 제공하는 가격 및 라이선스 정책은 크게 **구글 계정(Google Account)** 기반 요금제와 **구글 클라우드(GCP) 프로젝트**를 이용한 사용량 기반 요금제(Pay-as-you-go) 두 가지로 나뉩니다.

![Pricing 정책 안내][image1]

#### **① Google Account 라이선스**
*   **지원 모델**: 구글의 Gemini 모델군뿐만 아니라, Claude 및 gpt-oss 계열 모델까지 넓은 범위의 모델을 직접 호출해 사용할 수 있습니다.
*   **동작 및 Quota**: 사용자가 구입한 개인/조직 요금제 등급(Free Tier / Google AI Pro / Google AI Ultra)에 따른 라이선스 할당량(Quota) 내에서 동작합니다.
*   **2026년 12월 업데이트 참고**: 위 표는 2026년 6월 시점 기준이며, 이후 조직용 요금제로 **Gemini Team Standard / Team Premium**, **Workspace Pay-As-You-Go(선불 AI 크레딧 풀)** 및 **Gemini Admin Console** 기반 라이선스 관리가 추가되었고, Antigravity 2.0은 데스크톱 App·CLI(`agy`)·IDE 확장·Web([Antigravity 2.0 Web 가이드](/ai/2026/11/20/antigravity-2-web-guide/))까지 멀티 서피스로 확장되었습니다. 최신 요금과 모델 한도는 공식 가격 페이지를 확인하세요.
*   **더 알아보기**: [https://antigravity.google/pricing](https://antigravity.google/pricing)

#### **② Vertex AI Gemini API (GCP 프로젝트 연동)**
*   **지원 모델**: Google Cloud Agent Platform(Vertex AI)의 **Only Gemini API** 모델만 호출해 사용할 수 있습니다. (gpt-oss 나 Claude 모델은 사용할 수 없습니다.)
*   **과금 방식**: 본인의 구글 클라우드 프로젝트(GCP Project)에 직접 연결되어 실제 사용한 토큰 양에 맞춰 GCP 과금 체계로 비용이 정산됩니다.

---

## 2. 사용자 로그인 및 환경 설정

Antigravity 앱을 처음 실행하면 마주하는 사용자 인증 화면에서는 앞서 살펴본 두 가지 라이선스 체계에 맞춰 로그인 방식을 선택해야 합니다.

![사용자 로그인 화면][image2]

#### **① Continue with Google (구글 계정 로그인)**
*   구글 개인 계정 또는 Workspace 계정을 사용하여 로그인하는 표준적인 방식입니다.
*   로그인한 계정이 보유하고 있는 라이선스 등급(`Free Tier`, `Google AI Pro`, `Google AI Ultra`)에 맞춰 즉시 Antigravity의 전체 기능을 사용할 수 있습니다.

#### **② Use Google Cloud project instead (GCP 프로젝트 로그인)**
*   구글 클라우드 에이전트 플랫폼(Vertex AI)의 Gemini API를 연동하여 동작하는 방식입니다.
*   이 방식을 사용하려면 로그인하는 사용자 계정이나 그룹에 해당 GCP 프로젝트 상에서 Vertex AI 모델을 호출할 수 있도록 명시적인 **IAM 권한**이 부여되어 있어야 합니다.
*   **필수 IAM 역할**: `Agent Platform User` (`roles/aiplatform.user`)
*   **더 알아보기**: [https://antigravity.google/docs/enterprise](https://antigravity.google/docs/enterprise)

---

## 3. 실전 트러블슈팅 가이드 (대표적인 오류 3선)

기업용 Google Workspace 환경이나 보안 정책이 엄격한 구글 클라우드 환경에서 Antigravity를 연동할 때, 많은 사용자들이 로그인 혹은 첫 프롬프트 실행 단계에서 에러를 겪곤 합니다. 가장 대표적인 3가지 사례의 원인과 즉시 해결하는 방법을 정리해 드립니다.

---

### **오류 ① “We are sorry, but you do not have access to Google Cloud Platform.”**

![GCP 접근 차단 오류 화면][image3]

*   **발생 시점**: Antigravity에서 **Continue with Google** 혹은 **Use Google Cloud project instead** 버튼을 눌러 로그인 인증을 진행하는 과정에서 웹브라우저 창에 위 메시지가 표시됩니다.
*   **원인**: 회사의 Google Workspace 조직(Org) 정책에서 **Google Cloud Platform** 서비스 자체가 비활성화(OFF)되어 있는 경우에 발생합니다.
*   **해결 방법**: Workspace 관리자(Admin) 계정으로 구글 관리 콘솔에 로그인한 뒤, 아래 서비스 상태를 **ON**으로 변경해야 합니다.
    *   **경로**: [*admin.google.com*](http://admin.google.com/) > **앱(Apps)** > **추가 Google 서비스(Additional Google services)** > **Google Cloud Platform**
    *   서비스 상태가 **모든 사용자에 대해 사용(ON)**으로 되어 있는지 확인하고, 꺼져 있다면 켭니다.

![Workspace GCP 서비스 상태 확인][image4]

---

### **오류 ② “Sorry, this account is ineligible to use Antigravity.”**

![Antigravity 사용 부적합 오류 화면][image5]

*   **발생 시점**: Antigravity 앱 화면 내에서 **Continue with Google**로 로그인을 완료한 직후, 메인 인터페이스 대신 위 메시지가 발생하며 앱 진입이 차단됩니다.
*   **원인**: 조직 정책에서 구글 AI 도구(Code Assist)를 임직원 개별적으로 구입하거나 사용하지 못하도록(Allow access for individuals) 차단해 둔 경우입니다.
*   **해결 방법 (관리자 설정)**:
    *   **경로**: [*admin.google.com*](http://admin.google.com/) > **앱(Apps)** > **추가 Google 서비스(Additional Google services)** > **Google Cloud Platform** > **AI developer tools settings**
    *   `Allow access to Code Assist for individuals...` 항목을 찾아 체크를 설정해야 합니다.

![AI 개발자 도구 개별 액세스 허용 설정][image6]

*   **만약 정책 변경이 불가능하다면?**:
    회사의 강력한 보안 가이드라인으로 인해 해당 설정을 켤 수 없는 상태라면, 구글 계정 로그인 방식 대신 **GCP 프로젝트 로그인 방식**으로 우회하여 사용해야 합니다.
    *   Antigravity 첫 화면에서 **Use Google Cloud project instead**를 누른 뒤, 사내에 구축된 구글 클라우드의 **Project ID**를 세팅하면 Vertex AI 기반의 Gemini API를 정상적으로 안전하게 사용할 수 있습니다.

![GCP Project ID 연동 화면][image7]

---

### **오류 ③ “Error Permission ‘aiplatform.endpoints.predict’ denied on resource”**

![predict 권한 거부 오류 화면][image8]

*   **발생 시점**: **Use Google Cloud project instead**를 통해 GCP 프로젝트를 연동하고 로그인은 성공했으나, 채팅 창에 첫 프롬프트를 입력하고 전송하자마자 위 Permission Denied 메시지가 반환되는 경우입니다.
*   **원인**: 사용자가 연동 설정한 GCP 프로젝트에 대해 Vertex AI 모델 예측을 호출할 수 있는 `aiplatform.endpoints.predict` 권한이 없기 때문입니다.
*   **해결 방법**: 구글 클라우드 관리자가 해당 GCP 프로젝트의 IAM 메뉴에서 해당 사용자 또는 그룹 계정에 아래의 역할을 명시적으로 할당해 주어야 합니다.
    *   **필수 IAM 역할**: **Agent Platform User** (`roles/aiplatform.user`)

---

[image1]: /assets/image/posts/antigravity-login-guide/image1.png
[image2]: /assets/image/posts/antigravity-login-guide/image2.png
[image3]: /assets/image/posts/antigravity-login-guide/image3.png
[image4]: /assets/image/posts/antigravity-login-guide/image4.png
[image5]: /assets/image/posts/antigravity-login-guide/image5.png
[image6]: /assets/image/posts/antigravity-login-guide/image6.png
[image7]: /assets/image/posts/antigravity-login-guide/image7.png
[image8]: /assets/image/posts/antigravity-login-guide/image8.png