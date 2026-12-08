// 사이드카: CUELO SUBAGENT 보관 기록 패널용 읽기 전용 백엔드. http://127.0.0.1:30144
//
//   GET /health
//   GET /archive?session=<uuid>
//   GET /transcript?session=<uuid>&name=<subagent>&limit=400
//
// 로직은 lib/services/subagent-archive-service.mjs 하나다. 웹 앱은 Next 서버 안에서 그 모듈을 바로
// 부르고, 이 파일은 같은 모듈을 HTTP로 감싸 health 계약과 직접 호출을 그대로 유지한다.
'use strict';
const http = require('http');
const { handleSubagentRequest } = require('../../../lib/services/subagent-archive-service.mjs');

const PORT = Number(process.env.OMP_SUBAGENT_PORT) || 30144;

const server = http.createServer(function (req, res) {
    handleSubagentRequest({
        method: req.method,
        url: req.url,
        origin: req.headers.origin,
        port: PORT,
    }).then(function (result) {
        if (res.writableEnded) return;
        res.writeHead(result.status, result.headers);
        res.end(result.body);
    });
});

server.listen(PORT, '127.0.0.1', function () {
    console.log('subagent sidecar on http://127.0.0.1:' + PORT + '/archive');
});
