// 베타 초대 메일 SES 발송 어댑터 (RPL-464 Phase 4, 설계 ses-minimal-design.md 2.2). invite-send.mjs의 sender 포트를 구현한다.
//
// 규칙:
//   - SendEmail(SESv2) 명령 한 번만 보낸다. SDK 재시도가 켜져 있으면 응답 유실 뒤 중복 발송이 생기므로 호출 전에 거부한다(fail-closed).
//   - 확실히 나가지 않은 거부(MessageRejected 등)만 SendRejectedError다 → send_failed. 그 밖의 오류는 그대로 던진다 → send_unknown(자동 재발송 없음).
//   - 반환은 messageId뿐이다. 수신 주소·토큰·링크는 로그나 반환값에 넣지 않는다. 이 모듈은 로그를 남기지 않는다.
//   - SDK 명령 클래스(SendEmailCommand)와 클라이언트는 호출자가 주입한다. 이 모듈은 AWS SDK를 직접 import하지 않는다.
//
// 범위 밖: 실제 Lambda 연결, SES 샌드박스·운영 접근 상태, IAM 허용. 실제 발송은 Apply와 활성화 이후다(NOT_RUN).
import { verifyNoRetryClient } from "./common.mjs";
import { SendRejectedError } from "./invite-send.mjs";
import { buildInviteLink, renderInviteMail } from "./mail-templates.mjs";
import { INVITE_TTL_SECONDS } from "./invite-token.mjs";

// 확실히 나가지 않았다고 볼 수 있는 SES 오류 이름(설계 2.2). 나머지는 결과 불명으로 본다.
const REJECT_CODES = new Set([
  "MessageRejected",
  "MailFromDomainNotVerifiedException",
  "AccountSuspendedException",
  "SendingPausedException",
  "BadRequestException",
]);

const TAG_NAME = "ses_notify";

export function createSesSender({
  client, SendEmailCommand, fromAddress, fromDisplayName, configurationSet, replyTo, inviteBaseUrl, serviceName, supportContact, tag = "beta-invite",
}) {
  if (!client || typeof client.send !== "function") throw new Error("SES 클라이언트 주입이 없다");
  if (typeof SendEmailCommand !== "function") throw new Error("SendEmailCommand 주입이 없다");
  if (typeof fromAddress !== "string" || fromAddress === "") throw new Error("발신 주소 설정이 없다");
  if (typeof configurationSet !== "string" || configurationSet === "") throw new Error("구성 세트 설정이 없다");
  // 발신 표시 이름은 설정값이다(Owner 결정 RPL-464 코멘트 11629 계열). 줄바꿈과 따옴표는 헤더 주입이므로 거부한다.
  // 비ASCII(예: 가운뎃점)는 Simple 형식에서 SDK가 인코딩한다. Raw 형식을 쓰면 RFC 2047 인코딩이 필요하다(현재 Raw 미사용).
  if (fromDisplayName !== undefined && (typeof fromDisplayName !== "string" || /[\r\n"]/.test(fromDisplayName) || fromDisplayName.trim() === "")) {
    throw new Error("발신 표시 이름 설정이 맞지 않다");
  }
  const fromValue = fromDisplayName ? `"${fromDisplayName.trim()}" <${fromAddress}>` : fromAddress;
  // 기준 URL을 시작 시점에 검증한다(잘못된 값으로 발송하지 않는다).
  buildInviteLink(inviteBaseUrl, "validation-token");

  return {
    async sendInvite({ to, token, expiresAt }) {
      // 호출 전 재시도 확인. 확인되지 않으면 SES를 부르지 않는다(확실히 미발송 → send_failed).
      if (!(await verifyNoRetryClient(client))) throw new SendRejectedError("client_unverified");
      void expiresAt; // 만료 시각은 메일 문구의 고정 시간(INVITE_TTL_SECONDS)으로 표현한다.
      const mail = renderInviteMail({
        inviteUrl: buildInviteLink(inviteBaseUrl, token),
        expiresHours: Math.round(INVITE_TTL_SECONDS / 3600),
        serviceName,
        supportContact,
      });
      const input = {
        FromEmailAddress: fromValue,
        Destination: { ToAddresses: [to] },
        ConfigurationSetName: configurationSet,
        EmailTags: [{ Name: TAG_NAME, Value: tag }],
        Content: {
          Simple: {
            Subject: { Data: mail.subject, Charset: "UTF-8" },
            Body: { Text: { Data: mail.text, Charset: "UTF-8" } },
          },
        },
      };
      if (typeof replyTo === "string" && replyTo !== "") input.ReplyToAddresses = [replyTo];
      let out;
      try {
        out = await client.send(new SendEmailCommand(input));
      } catch (err) {
        if (REJECT_CODES.has(err?.name)) throw new SendRejectedError("ses_rejected");
        throw err;
      }
      return { messageId: typeof out?.MessageId === "string" ? out.MessageId : undefined };
    },
  };
}
