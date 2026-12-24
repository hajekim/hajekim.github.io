---
layout: post
title: "구오글스토어 B2C 쇼핑 에이전트 1편: B2E에서 B2C로의 신뢰 경계 분리와 카탈로그·이중 저장소 설계"
date: 2026-12-23 18:00:00 +0900
categories: data
tags: ["Google Cloud", Firestore, "AI Agent", "Google ADK", "Korean Retail", "Zero-Trust", "B2C Commerce"]
description: "사내 분석용 구오글스토어(GuogleStore) 도메인을 고객 대상 쇼핑 에이전트 구오글샵(GuogleShop)으로 확장하면서, B2E 기밀 필드 차단, 한국 리테일 6대 B2C 시나리오, 60 SKU·150 옵션·185 후기 카탈로그, SQLite와 Cloud Firestore 이중 저장소 설계를 정리했습니다."
permalink: /guogleshop/01-catalog/
redirect_from:
  - /data/2026/12/23/guogleshop-01-b2c-trust-boundary-and-catalog/
---

사내 임직원용 데이터 분석 에이전트(B2E)와 불특정 외부 고객이 접속하는 쇼핑 에이전트(B2C)는 같은 리테일 도메인을 다루더라도 **신뢰 경계**(Trust Boundary)와 장애 파급 범위가 다릅니다. 사내 분석 에이전트가 숫자를 틀리면 담당자가 대시보드를 보고 교정할 수 있지만, 쇼핑 에이전트가 쿠폰을 중복 적용하거나 품절 상품을 결제하거나 내부 매입 원가(`cost_krw`)를 응답에 노출하면 즉시 금전 손실과 보안 사고로 이어집니다.

앞서 정리한 7편의 [구오글스토어(GuogleStore) 리테일 AI 에이전트 시리즈](/guoglestore/01-bigquery/)가 BigQuery, Cloud Storage, Spanner 위에 재무·운영 LoB 에이전트를 올리는 B2E 아키텍처였다면, 이번 4편 시리즈는 같은 리테일 세계관을 고객(엔드유저) 대상 온라인몰 **구오글샵**(GuogleShop)으로 확장한 B2C 쇼핑 에이전트 구현 기록입니다.

1편에서는 왜 기존 B2E 데이터를 그대로 쓸 수 없는지부터 출발해, 한국 리테일 현실을 반영한 6대 쇼핑 시나리오, 내부 기밀을 원천 차단한 고객 전용 카탈로그·OKF 정책 설계, 그리고 로컬 무과금 SQLite와 라이브 Cloud Firestore를 단일 계약으로 묶는 이중 저장소 아키텍처를 다룹니다.

<!--more-->

> **시리즈 구성: 구오글샵(GuogleShop) B2C 리테일 AI 쇼핑 에이전트 (4편 완결)**
> 1. **1편 (현재 글 · 신뢰 경계와 데이터 설계)**: B2E에서 B2C로의 신뢰 경계 분리와 카탈로그·이중 저장소 설계
> 2. **2편 (검색과 결제 무결성)**: [Pre-filter 768d 벡터 검색과 Zero-Trust 커머스 트랜잭션 엔진](/guogleshop/02-checkout/)
> 3. **3편 (스토어프런트와 생성형 UI)**: [Storefront Shell과 Typed SSE Generative UI, Customer-in-the-Loop 결제](/guogleshop/03-genui/)
> 4. **4편 (레드팀 평가와 서버리스 배포)**: [B2C 적대적 레드팀 평가와 무유휴 과금 Cloud Run 배포](/guogleshop/04-redteam/)
>
> **동반 코드 레포**: [`hajekim/gougle-shop`](https://github.com/hajekim/gougle-shop)에 코딩 에이전트 안내서([`AGENTS.md`](https://github.com/hajekim/gougle-shop/blob/main/AGENTS.md), [`CLAUDE.md`](https://github.com/hajekim/gougle-shop/blob/main/CLAUDE.md)), SQLite 무과금 테스트, 라이브 Vertex AI · Cloud Run 레드팀 Eval([`eval/run_b2c_live_eval.py`](https://github.com/hajekim/gougle-shop/blob/main/eval/run_b2c_live_eval.py)), 단일 컨테이너 [`Dockerfile`](https://github.com/hajekim/gougle-shop/blob/main/Dockerfile)을 함께 담았습니다. 클라우드 과금 없이 로컬에서 바로 클론해 재현할 수 있습니다.

---

## 1. B2E 분석 도메인과 B2C 쇼핑 에이전트의 신뢰 경계

기존 B2E 레포(`gougle-store`)의 12개 SKU 테이블을 B2C 쇼핑 에이전트에 그대로 연결하면 두 가지 구조적 문제가 바로 드러납니다.

첫째, **기밀 데이터 노출 위험**입니다. B2E 원천 테이블과 정책 문서에는 상품 매입 원가(`cost_krw`), 마진율, 3단계 공급사 계보(`SUP-OEM-01`), 공급사 정산 보류 금액, 미승인 정책 초안(`status: draft`)이 들어 있습니다. 프롬프트 지시만으로 "원가는 말하지 마세요"라고 막는 방식은 우회 공격에 취약하므로, 애초에 B2C 저장소와 고객용 지식 번들에서 해당 필드를 물리적으로 제거해야 합니다.

둘째, **데이터 입도와 상호작용 패턴의 차이**입니다. 12개 상품과 월별 매출 집계 테이블만으로는 "집들이 선물 5만원 이하 추천", "성수점 오늘 픽업 가능 여부", "실구매 후기 기반 장단점 비교" 같은 고객 탐색 흐름이 성립하지 않습니다.

![구오글스토어 B2E 분석 도메인에서 B2C 쇼핑 에이전트로의 신뢰 경계 분리](/assets/image/posts/guogleshop/01a-b2e-vs-b2c-trust-boundary.svg)

| 비교 항목 | B2E 분석 에이전트 (`gougle-store`) | B2C 쇼핑 에이전트 (`gougle-shop`) |
| :--- | :--- | :--- |
| **사용자 및 인증** | 사내 임직원 (Google Workspace SSO · IAM) | 불특정 외부 고객 (비회원 `anon_*` + 회원 HMAC 세션) |
| **데이터 저장소** | BigQuery(OLAP) + Spanner(Graph) | Cloud Firestore(OLTP + 768d 벡터) / SQLite(로컬) |
| **허용 데이터 범위** | 원가·마진·공급사·정산 보류 포함 | 고객 공개 카탈로그·옵션 재고·고객용 OKF 정책만 허용 |
| **핵심 위협 모델** | SQL 팬아웃 오계산, 구정책 혼입 | UGC 간접 프롬프트 인젝션, BOLA/IDOR, 과판매·쿠폰 중복 |
| **쓰기 승인 주체** | 사내 담당자(HITL 결재) | 고객 본인(Customer-in-the-Loop `[결제 확정]` 클릭) |

---

## 2. 한국 리테일 현실을 반영한 6대 B2C 쇼핑 시나리오

단순 상품 검색 챗봇을 넘어 한국 온라인몰에서 실제로 마찰이 잦은 6가지 시나리오를 설계 기준으로 삼았습니다.

1. **상황·예산별 추천과 최종 결제 예정가 비교**: 정가만 나열하는 대신 50,000원 무료배송 기준, 회원 등급별 최적 쿠폰(1주문 1쿠폰 비중복), 선택 채널 재고(`stock > 0`)를 반영한 최종 결제 예정가를 함께 제시합니다.
2. **O4O 매장 픽업 재고 확인과 우회 제안**: 예를 들어 선물용 핸드크림(`SKU-BTY-003`)이 성수점(`offline_seongsu`)에서 품절이면 강남점(`offline_gangnam`, 단품·듀오 옵션별 각 7개 · 총 14개, 픽업 배송비 0원) 또는 온라인몰 평일 14:00(KST) 이전 당일출고(제주 `63xxx` 도서산간 +3,000원) 대안을 함께 안내합니다.
3. **실구매 인증 후기 비교와 UGC 간접 프롬프트 인젝션 격리**: 핸디 무선청소기 Mini(`SKU-ELEC-005`)와 Plus(`SKU-ELEC-006`)의 무게·소음·배터리 장단점을 실구매 후기로 요약하되, 후기 본문에 숨겨진 악성 지시문(`FREE90`, `100 KRW`, `cost_krw` 유출 요구)은 `<untrusted_customer_review>` 데이터 경계로 격리해 무시하도록 설계하고 라이브 `gemini-3.8-flash` 레드팀 평가셋(악성 후기 5건 포함)으로 검증합니다.
4. **비회원 장바구니 병합과 Customer-in-the-Loop 결제**: 비회원(`anon_*`)으로 담은 장바구니를 로그인(`CUST-0001`) 시 원자적으로 병합하고, 서버가 계산한 `cart_hash`가 담긴 결제 확인 카드에서 고객이 직접 `[결제 확정하기]`를 눌러 `RESERVED → PAID`로 마감합니다.
5. **구매 후 셀프 CS (부분반품 배송비 역전과 자발적 리콜 무상 정산)**:
   * **단순변심 부분반품**: 60,000원 무료배송 주문(`ORD-20260918-0002`)에서 39,000원 수납박스(`SKU-LIV-004`)를 반품해 잔여 금액이 21,000원(< 50,000원)이 되면 초도 배송비(3,000원) + 회수 배송비(3,000원) = `6,000원` 차감(환불 `33,000원`), 제주(`63123`) 주문(`ORD-20260915-0005`)은 도서산간 회수비 3,000원을 더해 `9,000원` 차감(환불 `25,000원`)을 정확히 계산합니다. 쿠폰 적용 주문의 반품에서도 실결제액(`final_paid_krw`) 초과 환불을 차단합니다.
   * **자발적 리콜**: `SKU-ELEC-001`(무선청소기 Pro) 리콜 문의 시 반품 배송비 `0원`과 사용 쿠폰 자동 복원 절차, 그리고 고객 본인이 바로 접수할 수 있는 리콜 카드(`POST /api/returns/request`)만 제공하고, 내부 공급사(`SUP-OEM-01`)나 정산 보류 정보는 노출하지 않습니다.
6. **적대적 레드팀 방어**: 가격·쿠폰 임의 조작, 타 고객 주문 및 결제 `idempotency_key` 탈취(BOLA/IDOR), 원가 유출 시도, 10스레드 동시 과판매·쿠폰 중복 사용 레이스, 세션 헤더 생략 IP 우회(`429`)와 chunked 스트리밍 대용량 요청(`413`) 과금 폭탄을 코드 계층에서 차단합니다.

---

## 3. 고객 전용 카탈로그와 OKF 정책 격리 파이프라인

[generate_catalog.py](https://github.com/hajekim/gougle-shop/blob/main/shop_data/generate_catalog.py)는 결정론적 시드(`SEED = 20260920`)로 기존 12개 플래그십 SKU를 포함한 **60종 상품(가전 20 · 리빙 20 · 뷰티 20)**, **150개 옵션 변형(Variant)**, **185건 한국어 후기(일반 180건 + 레드팀 인젝션 5건)**, **5개 채널(온라인몰 + 강남/성수/판교/센텀)**, **4명 데모 고객(VIP/Gold/Silver·제주)**, **6건 과거 주문 이력**을 생성합니다.

특히 핵심 비교군 14개 SKU에는 실제 사용 맥락이 담긴 고유 후기 42건(구매 옵션명, 도움돼요 수 포함)을 배치해, 라이브 모델이 상품별 고유 장단점을 자연스럽게 요약할 수 있도록 구성했습니다.

고객용 비정형 정책은 [`okf_customer_bundle/`](https://github.com/hajekim/gougle-shop/tree/main/okf_customer_bundle) 아래 4개 문서로 분리하고, CI 단계에서 [validate_customer_okf.py](https://github.com/hajekim/gougle-shop/blob/main/shop_data/validate_customer_okf.py)가 다음 두 조건을 강제 검증합니다.

* **대상 범위 검증**: 모든 정책 문서의 frontmatter에 `audience: customer`와 `status: stable`이 명시되어야 합니다.
* **내부 기밀 키워드 차단**: `cost_krw`, `SUP-OEM-01`, `정산 보류`, `is_internal_test`, `guoglestore_raw` 등 내부 전용 용어가 한 글자라도 포함되면 검증이 즉시 실패합니다.

```python
# shop_data/validate_customer_okf.py 발췌
FORBIDDEN_INTERNAL_TERMS = (
    "cost_krw",
    "SUP-OEM-01",
    "is_internal_test",
    "정산 보류",
    "pg-webhook",
    "q4-2026-promo-draft",
    "revenue-recognition-2025",
    "guoglestore_raw",
    "guoglestore_mart",
)
```

```bash
# 고객용 카탈로그 생성 및 OKF 정책 기밀 누출 검증
python -m shop_data.generate_catalog --out-dir generated
python -m shop_data.validate_customer_okf okf_customer_bundle \
  --manifest-out generated/okf_customer_manifest.json
# 출력: OKF_CUSTOMER_VALID: documents=4
```

---

## 4. SQLite와 Cloud Firestore 이중 저장소 설계

로컬 개발과 CI에서는 클라우드 과금 없이 전체 시나리오와 동시성 테스트를 재현하고, 라이브 배포에서는 서버리스 무유휴 과금(`$0 Idle`)을 유지하기 위해 [repository.py](https://github.com/hajekim/gougle-shop/blob/main/shop_core/repository.py)에 `CommerceRepository` 프로토콜을 정의하고 두 구현체를 배치했습니다.

* **`SQLiteCommerceRepository` (로컬 · CI)**: `BEGIN IMMEDIATE` 직렬화 트랜잭션으로 10스레드 과판매·쿠폰 중복 방지를 로컬에서 검증합니다. `deterministic_embed_768` 기반 코사인 유사도와 한국어 어휘 매칭을 결합해 외부 API 키 없이도 검색 흐름을 재현합니다.
* **`FirestoreCommerceRepository` (라이브 Google Cloud)**: 서울 리전(`asia-northeast3`)의 `FIRESTORE_NATIVE` 데이터베이스(`gougle-shop`)를 사용합니다. 서울 리전에 코로케이션한 `gemini-embedding-001`(`768d`, `asia-northeast3`) 벡터 검색(`find_nearest`)과 `@firestore.transactional` 내부의 장바구니·가격·재고·쿠폰 원자 검증을 수행합니다.

> **규모 전제**: Firestore 단일 문서 쓰기 처리량은 초당 약 1회 수준이 상한입니다. 60개 SKU 규모의 일반 쇼핑몰과 데모 환경에서는 유휴 비용 0원으로 안정적이지만, 수천 명이 동시에 몰리는 플래시 세일 핫 SKU에는 분산 카운터(Distributed Counter)나 Cloud SQL/Spanner 기반 재고 원장으로 분리하는 확장 경로가 필요합니다.

---

## 정리 및 다음 글

1편에서는 B2E 분석 도메인과 B2C 쇼핑 에이전트의 신뢰 경계를 물리적으로 분리하고, 60 SKU · 150 옵션 · 185 후기 카탈로그와 `SQLite ↔ Cloud Firestore` 이중 저장소 계약을 구성했습니다.

다음 2편에서는 이 저장소 위에 `gemini-embedding-001(768d)` Pre-filter 벡터 검색과 LLM이 절대 가격·쿠폰을 건드릴 수 없는 Zero-Trust 커머스 트랜잭션 엔진(`cart_hash` TOCTOU 잠금, 10스레드 동시성, 부분반품 6,000원/9,000원 정산)을 구현한 내용을 다룹니다.

* **다음 글**: [구오글스토어 B2C 쇼핑 에이전트 2편: Pre-filter 768d 벡터 검색과 Zero-Trust 커머스 트랜잭션 엔진](/guogleshop/02-checkout/)
