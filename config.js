/* 서버 주소 설정. 배포 후 실제 Workers 주소로 바꾸세요. */
window.PDS_CONFIG = { API_BASE: "https://pds-diary-api.jaeminlee93.workers.dev" };

/* 개발용: 화면을 localhost에서 열 때만 ?api=http://127.0.0.1:8787 로 서버 주소를 바꿀 수 있습니다. */
(function () {
  var host = location.hostname;
  if (host !== "localhost" && host !== "127.0.0.1") return;
  var api = new URLSearchParams(location.search).get("api");
  if (api && /^http:\/\/(127\.0\.0\.1|localhost):\d{2,5}$/.test(api)) {
    window.PDS_CONFIG.API_BASE = api;
  }
})();
