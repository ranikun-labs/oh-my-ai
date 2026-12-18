package locale2e;

import com.ranikunlabs.platform.identity.adapter.devai.DevVerificationMailbox;
import com.ranikunlabs.platform.identity.adapter.devai.LazySecretKeyProvider.SecretFetcher;
import org.springframework.boot.autoconfigure.AutoConfiguration;
import org.springframework.boot.autoconfigure.condition.ConditionalOnBean;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.context.annotation.Bean;
import org.springframework.core.annotation.Order;
import org.springframework.http.HttpMethod;
import org.springframework.http.ResponseEntity;
import org.springframework.security.config.annotation.web.builders.HttpSecurity;
import org.springframework.security.web.SecurityFilterChain;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;

import java.security.SecureRandom;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;

/**
 * 로컬 통합 E2E 전용 보조 설정 (RPL-547). 제품 소스에는 없고 하네스가 classpath로만 얹는다.
 * 시스템 프로퍼티 {@code -Dlocal.e2e.enabled=true}가 있을 때만 Bean이 생긴다(run-identity.sh가 넣는다). Spring 프로필에 묶지 않으므로
 * lambda 프로필 그대로(StreamLambdaHandler, 우회 없음)도, 기존 우회 경로(SHIM_PROFILE_ONLY=local)도 같은 클래스로 기동한다.
 *
 * <ol>
 *   <li>SecretFetcher: 실행할 때마다 무작위 48바이트 키를 secretId별로 만든다. 값은 로그·파일에 쓰지 않는다.
 *       (Secrets Manager 대역. DEV의 실제 Secret 조회·권한은 DEV E2E 항목이다.)</li>
 *   <li>우편함 진단 경로: 시험 전용 발송 어댑터(sender=dev, DevVerificationMailbox)가 받은 코드를 별도 프로세스 시험이 꺼낼 수 있게
 *       GET /__local-e2e/mailbox?email= 로 돌려준다. 하네스 classpath에만 있고, 위 프로퍼티가 있을 때만 열리며, 게이트웨이는
 *       이 경로를 공개 호스트로 전달하지 않는다(shim 포트에 직접 접속해서만 쓴다).</li>
 * </ol>
 */
@AutoConfiguration
@ConditionalOnProperty(prefix = "local.e2e", name = "enabled", havingValue = "true")
public class LocalE2eAutoConfiguration {

    @Bean
    SecretFetcher localE2eSecretFetcher() {
        Map<String, byte[]> keys = new ConcurrentHashMap<>();
        SecureRandom random = new SecureRandom();
        return secretId -> keys.computeIfAbsent(secretId, id -> {
            byte[] key = new byte[48];
            random.nextBytes(key);
            return key;
        }).clone();
    }

    @Bean
    @Order(0)
    SecurityFilterChain localE2eDiagnosticChain(HttpSecurity http) throws Exception {
        http.securityMatcher(request -> HttpMethod.GET.matches(request.getMethod())
                        && ("/__local-e2e/mailbox".equals(request.getServletPath()) || "/__local-e2e/mailbox-counts".equals(request.getServletPath())))
                .csrf(csrf -> csrf.disable())
                .authorizeHttpRequests(authorize -> authorize.anyRequest().permitAll());
        return http.build();
    }

    @Bean
    @ConditionalOnBean(DevVerificationMailbox.class)
    MailboxDiagnostic localE2eMailboxDiagnostic(DevVerificationMailbox mailbox) {
        return new MailboxDiagnostic(mailbox);
    }
}

/** 우편함 진단 컨트롤러. 별도 최상위 클래스다(자동 구성 클래스의 중첩 클래스는 자동 등록되어 매핑이 겹친다). */
@RestController
class MailboxDiagnostic {
    private final DevVerificationMailbox mailbox;

    MailboxDiagnostic(DevVerificationMailbox mailbox) {
        this.mailbox = mailbox;
    }

    /** 우편함 카운터(코드 값은 없다). sent=인증 코드 메일 수, notice="가입이 만들어지지 않았다" 안내 수. 가입 응답 동일화(998210e) 확인용이다. */
    @GetMapping("/__local-e2e/mailbox-counts")
    public ResponseEntity<Map<String, Integer>> counts(@RequestParam("email") String normalizedEmail) {
        return ResponseEntity.ok(Map.of("sent", mailbox.sentCount(normalizedEmail), "notice", mailbox.noticeCount(normalizedEmail)));
    }

    @GetMapping("/__local-e2e/mailbox")
    public ResponseEntity<Map<String, String>> peek(@RequestParam("email") String normalizedEmail) {
        if (mailbox == null) {
            return ResponseEntity.status(404).body(Map.of("error", "mailbox disabled"));
        }
        return mailbox.peek(normalizedEmail)
                .map(code -> ResponseEntity.ok(Map.of("code", code)))
                .orElseGet(() -> ResponseEntity.status(404).body(Map.of("error", "no code")));
    }
}
