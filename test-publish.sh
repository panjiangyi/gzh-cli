#!/bin/bash
set -e

API_KEY="${API_KEY:?set API_KEY to the server API_KEY before running this script}"
BASE="${BASE_URL:-http://localhost:${PORT:-3009}}"

echo "=== 测试发布到 account1（URL query param）==="
weixin-mp-curl -s -X POST "$BASE/mpapi/full-publish?api_key=$API_KEY&app_name=account1" \
  -F 'title=测试文章-示例公众号A' \
  -F 'markdown=@test-article.md' \
  -F 'cover=@./test-cover.jpg' \
  -F 'author=示例公众号A' \
  -F 'publish_method=draft' | jq .

echo ""
echo "=== 测试发布到 account2（URL query param）==="
weixin-mp-curl -s -X POST "$BASE/mpapi/full-publish?api_key=$API_KEY&app_name=account2" \
  -F 'title=测试文章-示例公众号B' \
  -F 'markdown=@test-article.md' \
  -F 'cover=@./test-cover.jpg' \
  -F 'author=示例公众号B' \
  -F 'publish_method=draft' | jq .

echo ""
echo "=== 测试发布到 account2（form body，验证 bug 修复）==="
weixin-mp-curl -s -X POST "$BASE/mpapi/full-publish?api_key=$API_KEY" \
  -F 'title=测试文章-示例公众号B（form body app_name）' \
  -F 'markdown=@test-article.md' \
  -F 'cover=@./test-cover.jpg' \
  -F 'author=示例公众号B' \
  -F 'publish_method=draft' \
  -F 'app_name=account2' | jq .

echo ""
echo "=== 测试缺少 app_name（应返回 400）==="
weixin-mp-curl -s -X POST "$BASE/mpapi/full-publish?api_key=$API_KEY" \
  -F 'title=测试文章' \
  -F 'markdown=@test-article.md' \
  -F 'cover=@./test-cover.jpg' \
  -F 'publish_method=draft' | jq .
