import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ArrayNode;
import com.fasterxml.jackson.databind.node.ObjectNode;
import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;

import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.lang.reflect.Proxy;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.net.URLDecoder;
import java.nio.charset.StandardCharsets;
import java.util.Base64;
import java.util.List;
import java.util.Map;
import java.util.concurrent.Executors;

/**
 * 로컬 통합 E2E용 API Gateway(HTTP API, payload 1.0) 대역 (RPL-547).
 *
 * <p>브라우저·curl이 보낸 HTTP 요청을 API Gateway 프록시 이벤트(JSON)로 바꿔 실제
 * {@code StreamLambdaHandler#handleRequest}에 넘기고, 그 응답(statusCode·headers·multiValueHeaders·body)을
 * HTTP 응답으로 되돌린다. Lambda 실행부(Spring 컨텍스트, lambda 프로필)는 실제 코드 그대로다.
 * 이 대역이 하지 않는 것(DEV와 다른 점): 라우트 키 매칭(모든 경로를 /{proxy+}로 보낸다), 스로틀, 권한 부여자,
 * 스테이지 변수, 10MB·29초 한도, 실제 CORS 응답 처리(API Gateway 수준 CORS는 없다), TLS 종단.
 *
 * <p>사용: {@code java -cp "<lambdaZip 풀린 디렉터리>:<디렉터리>/lib/*" LocalApiGatewayShim.java <포트>}
 */
public final class LocalApiGatewayShim {

    private static final ObjectMapper JSON = new ObjectMapper();

    public static void main(String[] args) throws Exception {
        int port = Integer.parseInt(args.length > 0 ? args[0] : "18081");
        // 실제 핸들러를 리플렉션으로 만든다(클래스 초기화 때 Spring 컨텍스트가 뜬다. Lambda init 단계와 같다).
        Class<?> ctxType = Class.forName("com.amazonaws.services.lambda.runtime.Context");
        String profile = System.getenv("SHIM_PROFILE_ONLY");
        Object handler;
        java.lang.reflect.Method invoke;
        if (profile == null || profile.isBlank()) {
            Class<?> type = Class.forName("com.ranikunlabs.platform.core.lambda.StreamLambdaHandler");
            handler = type.getDeclaredConstructor().newInstance();
            invoke = type.getMethod("handleRequest", java.io.InputStream.class, java.io.OutputStream.class, ctxType);
        } else {
            // SHIM_PROFILE_ONLY=<name>: StreamLambdaHandler가 강제하는 lambda 프로필을 쓰지 않고 같은 컨테이너(SpringBootLambdaContainerHandler)를
            // 지정한 프로필 하나로 만든다. DEV 전용 발송 어댑터 가드가 "모든 활성 프로필이 dev·local·test"를 요구해 lambda 프로필과 함께는 기동하지 못하기 때문이다
            // (RESULTS-LOCAL 결함 D-6). lambda 설정 파일은 SPRING_CONFIG_IMPORT로 가져온다.
            Class<?> app = Class.forName("com.ranikunlabs.platform.core.PlatformCoreApplication");
            Class<?> c = Class.forName("com.amazonaws.serverless.proxy.spring.SpringBootLambdaContainerHandler");
            handler = c.getMethod("getAwsProxyHandler", Class.class, String[].class).invoke(null, app, new String[] {profile});
            invoke = c.getMethod("proxyStream", java.io.InputStream.class, java.io.OutputStream.class, ctxType);
        }
        var invokeFinal = invoke;
        Object context = context();

        HttpServer server = HttpServer.create(new InetSocketAddress(InetAddress.getByName("127.0.0.1"), port), 0);
        server.setExecutor(Executors.newFixedThreadPool(8));
        server.createContext("/", exchange -> {
            try {
                byte[] event = toEvent(exchange);
                ByteArrayOutputStream out = new ByteArrayOutputStream();
                try {
                    invokeFinal.invoke(handler, new ByteArrayInputStream(event), out, context);
                } catch (java.lang.reflect.InvocationTargetException e) {
                    respond(exchange, 502, "{\"shim\":\"handler threw\"}".getBytes(StandardCharsets.UTF_8), Map.of());
                    return;
                }
                fromResponse(exchange, JSON.readTree(out.toByteArray()));
            } catch (Exception e) {
                try {
                    respond(exchange, 500, "{\"shim\":\"shim error\"}".getBytes(StandardCharsets.UTF_8), Map.of());
                } catch (Exception ignored) {
                    // 응답 헤더가 이미 나갔다. 닫기만 한다.
                }
            } finally {
                exchange.close();
            }
        });
        server.start();
        System.out.println("LOCAL_API_GATEWAY_SHIM_READY port=" + port);
    }

    private static byte[] toEvent(HttpExchange ex) throws Exception {
        ObjectNode event = JSON.createObjectNode();
        String path = ex.getRequestURI().getRawPath();
        event.put("resource", "/{proxy+}");
        event.put("path", URLDecoder.decode(path, StandardCharsets.UTF_8));
        event.put("httpMethod", ex.getRequestMethod());
        ObjectNode headers = event.putObject("headers");
        ObjectNode multi = event.putObject("multiValueHeaders");
        for (Map.Entry<String, List<String>> h : ex.getRequestHeaders().entrySet()) {
            ArrayNode values = multi.putArray(h.getKey());
            h.getValue().forEach(values::add);
            headers.put(h.getKey(), String.join(",", h.getValue()));
        }
        String rawQuery = ex.getRequestURI().getRawQuery();
        if (rawQuery == null) {
            event.putNull("queryStringParameters");
            event.putNull("multiValueQueryStringParameters");
        } else {
            ObjectNode single = event.putObject("queryStringParameters");
            ObjectNode multiQ = event.putObject("multiValueQueryStringParameters");
            for (String pair : rawQuery.split("&")) {
                int eq = pair.indexOf('=');
                String k = URLDecoder.decode(eq < 0 ? pair : pair.substring(0, eq), StandardCharsets.UTF_8);
                String v = eq < 0 ? "" : URLDecoder.decode(pair.substring(eq + 1), StandardCharsets.UTF_8);
                single.put(k, v);
                ((multiQ.has(k)) ? (ArrayNode) multiQ.get(k) : multiQ.putArray(k)).add(v);
            }
        }
        event.putNull("pathParameters");
        event.putNull("stageVariables");
        ObjectNode rc = event.putObject("requestContext");
        rc.put("stage", "$default");
        rc.putObject("identity").put("sourceIp", ex.getRemoteAddress().getAddress().getHostAddress());
        byte[] body = ex.getRequestBody().readAllBytes();
        if (body.length == 0) {
            event.putNull("body");
            event.put("isBase64Encoded", false);
        } else {
            event.put("body", new String(body, StandardCharsets.UTF_8));
            event.put("isBase64Encoded", false);
        }
        return JSON.writeValueAsBytes(event);
    }

    private static void fromResponse(HttpExchange ex, JsonNode response) throws Exception {
        int status = response.path("statusCode").asInt(502);
        String bodyText = response.path("body").isNull() ? "" : response.path("body").asText("");
        byte[] body = response.path("isBase64Encoded").asBoolean(false)
                ? Base64.getDecoder().decode(bodyText) : bodyText.getBytes(StandardCharsets.UTF_8);
        // multiValueHeaders가 있으면 그것이 우선이다(API Gateway 1.0 규칙). 같은 이름의 headers 값은 버린다.
        Map<String, List<String>> out = new java.util.LinkedHashMap<>();
        JsonNode single = response.path("headers");
        single.fieldNames().forEachRemaining(n -> out.computeIfAbsent(n, k -> new java.util.ArrayList<>()).add(single.get(n).asText()));
        JsonNode multi = response.path("multiValueHeaders");
        multi.fieldNames().forEachRemaining(n -> {
            List<String> values = new java.util.ArrayList<>();
            multi.get(n).forEach(v -> values.add(v.asText()));
            out.put(n, values);
        });
        respond(ex, status, body, out);
    }

    private static void respond(HttpExchange ex, int status, byte[] body, Map<String, List<String>> headers) throws Exception {
        headers.forEach((k, vs) -> {
            if (!k.equalsIgnoreCase("content-length") && !k.equalsIgnoreCase("transfer-encoding")) {
                vs.forEach(v -> ex.getResponseHeaders().add(k, v));
            }
        });
        ex.sendResponseHeaders(status, body.length == 0 ? -1 : body.length);
        if (body.length > 0) {
            ex.getResponseBody().write(body);
        }
    }

    private static Object context() throws Exception {
        Class<?> ctx = Class.forName("com.amazonaws.services.lambda.runtime.Context");
        return Proxy.newProxyInstance(ctx.getClassLoader(), new Class<?>[] {ctx},
                (proxy, method, a) -> switch (method.getName()) {
                    case "getAwsRequestId" -> "local-" + java.util.UUID.randomUUID();
                    case "getRemainingTimeInMillis", "getMemoryLimitInMB" -> 1024;
                    case "getFunctionName" -> "local-identity-shim";
                    default -> null;
                });
    }
}
