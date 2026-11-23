import assert from "node:assert/strict"
import test from "node:test"

import { cookieValue } from "../src/http.mjs"

test("cookieValue 解析引号、转义与合并的 Set-Cookie", () => {
  const headers = new Headers()
  headers.getSetCookie = () => ['refresh_token="token%2Dvalue"; Path=/; HttpOnly']
  assert.equal(cookieValue(headers, "refresh_token"), "token-value")
  assert.equal(cookieValue(new Headers({
    "Set-Cookie": "other=1; Path=/, refresh_token=r2; Expires=Wed, 21 Oct 2026 07:28:00 GMT; Path=/",
  }), "refresh_token"), "r2")
  assert.equal(cookieValue(new Headers({ "Set-Cookie": "other=1; Path=/" }), "refresh_token"), "")
})
