#!/usr/bin/env node
// 필수 체크 거부 시험용. 병합하지 않는다. (RPL-533)
import assert from "node:assert/strict";

assert.equal("의도한 실패", "성공", "RPL-533: 필수 체크 거부 시험용 의도한 실패");
