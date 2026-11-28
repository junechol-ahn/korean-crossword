/*
 * Vercel 함수: 모든 /api/* 요청을 처리한다 (vercel.json 의 rewrite 가 이 함수로 보낸다)
 * 필요한 환경 변수 (Vercel 프로젝트 → Settings → Environment Variables)
 *   TURSO_DATABASE_URL   libsql://<db>-<org>.turso.io
 *   TURSO_AUTH_TOKEN     Turso DB 토큰
 *   ADMIN_TOKEN          관리자 화면 토큰 (16자 이상, 선택)
 */
'use strict';
if (!process.env.TRUST_PROXY) process.env.TRUST_PROXY = 'vercel';
const { createApp } = require('../app.js');

// 함수 인스턴스가 살아 있는 동안 DB 연결을 재사용한다
let app = null;

module.exports = function handler(req, res) {
  if (!process.env.TURSO_DATABASE_URL) {
    // Vercel 의 파일 시스템은 읽기 전용이라 로컬 SQLite 파일로 대신할 수 없다
    res.statusCode = 500;
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    return res.end(JSON.stringify({ error: '서버 설정 오류: TURSO_DATABASE_URL 환경 변수가 없어요.' }));
  }
  if (!app) app = createApp();
  return app.handle(req, res);
};
