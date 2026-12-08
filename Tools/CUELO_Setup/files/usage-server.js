// 사이드카: omp-web USAGE 패널용 백엔드. http://127.0.0.1:30142
//
//   GET  /usage                        CLI 사용량 + 로컬 계정 제어/저장 리셋
//   GET  /models                       CLI 모델 집계 (기존 fallback 유지)
//   POST /credential/<id>/{enable,disable,reset}
//   GET  /credits                      Hive·Anthropic 추정 사용액과 현재 사용하는 API 결제 화면 잔액 기록
//   POST /credits/settings             Hive 총액·시작일 또는 잔액 기록 {kind:"balance", wallet, value|null}
// 로직은 lib/services/usage-service.mjs 하나다. 웹 앱은 Next 서버 안에서 그 모듈을 바로 부르고, 이 파일은 같은
// 모듈을 HTTP로 감싸 health(OPTIONS /usage) 계약과 직접 호출을 그대로 유지한다.
// 만료 임박 리셋권 자동 점검과 모델 집계 예열은 웹 서버(instrumentation.ts)가 맡는다. 두 프로세스가 같은 profile을
// 따로 점검하지 않도록 이 사이드카는 띄우지 않는다.
'use strict';
const http = require('http');
const path = require('path');
const service = require('../../../lib/services/usage-service.mjs');

// 포트는 고정 30142 다. 환경변수는 두 번째 인스턴스를 띄워 새 라우트를 시험할 때만 쓴다
// (돌고 있는 사이드카를 죽이지 않아도 된다). OMP_EXE 와 같은 성격의 탈출구다.
const PORT = Number(process.env.OMP_USAGE_PORT || 30142);
service.setOmpRoot(path.join(__dirname, '..', '..', '..'));

// 계정 ON/OFF·리셋과 크레딧 설정 저장은 웹 서버만 한다. 리셋 결과 미상 기억과 설정 저장 순서는 프로세스마다 따로라,
// 두 프로세스가 함께 쓰면 소비됐을 수 있는 리셋을 다시 보내거나 저장 하나를 잃을 수 있다. 그래서 이 사이드카는
// 앱 Origin 이 붙어 와도 신뢰하지 않는 호출자와 같은 403 으로 거절한다. 읽기(OPTIONS·GET)는 예전 그대로다.
const MUTATION_PATH = /^\/(?:credential\/[1-9]\d*\/(?:disable|enable|reset)|credits\/settings)$/;
const REFUSED = '{"error":"untrusted_origin","code":"untrusted_origin"}';

function startServer(port = PORT, controls, readUsage, creditService) {
    // 핸들러 rejection 은 요청 하나의 실패로 끝내야 한다. 콜백이 promise 를 놓아두면
    // Bun 이 unhandled rejection 으로 프로세스를 끝내고, sidecar 가 사라진 뒤 모든 페이지가
    // 502 를 받는다(2026-09-16 실측).
    const server = http.createServer((req, res) => {
        const send = result => {
            if (!res.headersSent) res.writeHead(result.status, result.headers);
            if (!res.writableEnded) res.end(result.body);
        };
        // URL 해석까지 promise 안에서 한다. 해석할 수 없는 요청도 이 요청 하나의 500 으로 끝난다.
        Promise.resolve().then(() => {
            if (req.headers.host !== `127.0.0.1:${req.socket.localPort}`) {
                return { status: 403, headers: service.usageCorsHeaders(), body: '{"error":"untrusted_host","code":"untrusted_host"}' };
            }
            const url = new URL(req.url, 'http://127.0.0.1');
            if (req.method === 'POST' && MUTATION_PATH.test(url.pathname)) {
                return { status: 403, headers: service.usageCorsHeaders(), body: REFUSED };
            }
            return service.handleUsageRequest({
                method: req.method,
                url,
                origin: req.headers.origin,
                contentType: req.headers['content-type'],
                body: req,
            }, controls, readUsage, creditService);
        }).then(send, (error) => {
            console.error(`[request] ${req.method} ${req.url} ${error && error.message ? error.message : error}`);
            send(service.internalErrorResult());
        });
    });
    server.listen(port, '127.0.0.1', () => {
        console.log(`usage sidecar on http://127.0.0.1:${port}/usage`);
    });
    return server;
}

if (require.main === module) {
    startServer();
    void service.initializeControl();
}

module.exports = {
    ...service,
    startServer,
};
