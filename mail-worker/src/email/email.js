import PostalMime from 'postal-mime';
import emailService from '../service/email-service';
import accountService from '../service/account-service';
import settingService from '../service/setting-service';
import attService from '../service/att-service';
import constant from '../const/constant';
import fileUtils from '../utils/file-utils';
import { emailConst, isDel, settingConst } from '../const/entity-const';
import emailUtils from '../utils/email-utils';
import roleService from '../service/role-service';
import userService from '../service/user-service';
import telegramService from '../service/telegram-service';
import aiService from '../service/ai-service';
import webhookService from '../service/webhook-service';
import { notifyMailWs } from '../websocket/notify';

export async function email(message, env, ctx) {

	try {

		const {
			receive,
			tgChatId,
			tgBotStatus,
			forwardStatus,
			forwardEmail,
			webhookStatus,
			webhookUrl,
			webhookRetry,
			webhookSecret,
			ruleEmail,
			ruleType,
			r2Domain,
			noRecipient,
			blackSubject,
			blackContent,
			blackFrom,
			aiCode,
			aiCodeFilter,
			resendTokens,
			resendForwardMap,
			resendAutoDetect,
			resendAutoDetectAllowFrom
		} = await settingService.query({ env });

		if (receive === settingConst.receive.CLOSE) {
			message.setReject('Service suspended');
			return;
		}

		const reader = message.raw.getReader();
		let content = '';

		while (true) {
			const { done, value } = await reader.read();
			if (done) break;
			content += new TextDecoder().decode(value);
		}

		const email = await PostalMime.parse(content);


		// 拦截「绕回来的转发副本」：我们固定用 bxkj@arlenedesigns.com 当转发发信身份，
		// 如果外部邮箱（比如 iCloud）给这个地址配了转发规则，Resend 发出去的转发信
		// 会被原样转回来，信头 From 还是 bxkj@arlenedesigns.com、主题还是 [转发] 开头，
		// 绕一圈又落进收信入口。这种信直接拒收，完全不存，不出现在任何收件箱（包括全部邮件）。
		// 正常从 iCloud 转过来的信（发件人不是 bxkj@，或者主题不是 [转发] 开头）不受影响。
		const FORWARD_SENDER_FOR_LOOP_CHECK = 'bxkj@arlenedesigns.com';
		if (String(email.from?.address || '').trim().toLowerCase() === FORWARD_SENDER_FOR_LOOP_CHECK
			&& String(email.subject || '').startsWith('[转发]')) {
			message.setReject('Message rejected: forwarded copy loop detected');
			return;
		}

		const blockFlag = checkBlock(blackSubject, blackContent, blackFrom, email);

		if (blockFlag) {
			message.setReject('Message rejected');
			return;
		}

		let account = await accountService.selectByEmailIncludeDel({ env: env }, message.to);

		if (!account) {
			const baseEmail = emailUtils.getBaseEmail(message.to);
			if (baseEmail && baseEmail !== message.to) {
				account = await accountService.selectByEmailIncludeDel({ env: env }, baseEmail);
			}
		}

		if (!account && noRecipient === settingConst.noRecipient.CLOSE) {
			message.setReject('Recipient not found');
			return;
		}

		let userRow = {}

		if (account) {
			 userRow = await userService.selectByIdIncludeDel({ env: env }, account.userId);
		}

		if (account && userRow.email !== env.admin) {

			let { banEmail, availDomain } = await roleService.selectByUserId({ env: env }, account.userId);

			if (!roleService.hasAvailDomainPerm(availDomain, message.to)) {
				message.setReject('The recipient is not authorized to use this domain.');
				return;
			}

			if(roleService.isBanEmail(banEmail, email.from.address)) {
				message.setReject('The recipient is disabled from receiving emails.');
				return;
			}

		}


		if (!email.to) {
			email.to = [{ address: message.to, name: emailUtils.getName(message.to)}]
		}

		const toName = email.to.find(item => item.address === message.to)?.name || '';
		const code = await aiService.extractCode({ env }, email, { aiCode, aiCodeFilter });
		const fromAddress = email.from?.address || '';

		const params = {
			toEmail: message.to,
			toName: toName,
			sendEmail: fromAddress,
			name: email.from?.name || emailUtils.getName(fromAddress),
			senderEmail: message.from || '',
			subject: email.subject,
			code,
			content: email.html,
			text: email.text,
			cc: email.cc ? JSON.stringify(email.cc) : '[]',
			bcc: email.bcc ? JSON.stringify(email.bcc) : '[]',
			recipient: JSON.stringify(email.to),
			inReplyTo: email.inReplyTo,
			relation: email.references,
			messageId: email.messageId,
			userId: account ? account.userId : 0,
			accountId: account ? account.accountId : 0,
			isDel: isDel.DELETE,
			status: emailConst.status.SAVING
		};

		const attachments = [];
		const cidAttachments = [];

		for (let item of email.attachments) {
			let attachment = { ...item };
			attachment.key = constant.ATTACHMENT_PREFIX + await fileUtils.getBuffHash(attachment.content) + fileUtils.getExtFileName(item.filename);
			attachment.size = item.content.length ?? item.content.byteLength;
			attachments.push(attachment);
			if (attachment.contentId) {
				cidAttachments.push(attachment);
			}
		}

		let emailRow = await emailService.receive({ env }, params, cidAttachments, r2Domain);

		attachments.forEach(attachment => {
			attachment.emailId = emailRow.emailId;
			attachment.userId = emailRow.userId;
			attachment.accountId = emailRow.accountId;
		});

		try {
			if (attachments.length > 0) {
				await attService.addAtt({ env }, attachments);
			}
		} catch (e) {
			console.error(e);
		}

		emailRow = await emailService.completeReceive({ env }, account ? emailConst.status.RECEIVE : emailConst.status.NOONE, emailRow.emailId);

		// 有账号才推个人收件箱；无人收件（无 account / userId=0）只推全部邮件。
		notifyMailWs(env, ctx, emailRow);

		// ---- 自动转发（Resend）：(1) 信封映射优先；(2) 信头地址是映射表 key 时按信头映射；(3) 开关开着时自动识别信头 To 直转；失败只记日志，不影响收信 ----
		try {
			// 设置里存的是 JSON 字符串或对象；旧 KV 缓存可能缺字段，都在这里兜底。
			let forwardMap = {};
			try {
				const raw = resendForwardMap;
				const obj = typeof raw === 'string' ? JSON.parse(raw || '{}') : (raw || {});
				for (const [key, val] of Object.entries(obj)) {
					forwardMap[String(key).trim().toLowerCase()] = String(val).trim().toLowerCase();
				}
			} catch (e) {
				forwardMap = {};
			}

			const emailRe = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
			const toAddress = String(message.to || '').toLowerCase();
			const fromAddressLower = String(fromAddress || '').toLowerCase();
			const subject = String(emailRow.subject || '');
			const autoDetectOn = resendAutoDetect === 0 || resendAutoDetect === '0';

			// 白名单：逗号分隔；每一项是完整邮箱或 @域名；空 = 不限制。
			const allowList = String(resendAutoDetectAllowFrom || '').split(',')
				.map(s => String(s || '').trim().toLowerCase()).filter(Boolean);
			const senderAllowed = () => {
				if (allowList.length === 0) return true;
				const senderDomain = emailUtils.getDomain(fromAddressLower);
				return allowList.some(item => {
					if (item.startsWith('@')) return senderDomain === item.slice(1);
					if (item.includes('@')) return fromAddressLower === item;
					return senderDomain === item;
				});
			};

			// (2) 信头映射（新增）：自动识别开关开着、信头 To 恰好 1 个地址，且这个地址本身是映射表里的 key 时，
			// 转给这个 key 对应的映射目标（不是直接转给信头本人）。沿用第 3 步（自动识别直转）的大部分守卫，
			// 但不检查"信头地址是否在映射表的值里"——那条只是为了防第 3 步直转绕回重发，第 2 步本来就是在查 key，
			// 不能因为信头地址正好是某一行的值就被拦住。
			const detectHeaderMappedTarget = () => {
				if (!autoDetectOn) return null;
				const addrs = [...new Set(
					(Array.isArray(email.to) ? email.to : [])
						.map(item => String(item?.address || '').trim().toLowerCase())
						.filter(a => a)
				)];
				if (addrs.length !== 1) return null; // 0 个或多个收件人：分不清映射哪个，不转
				const candidate = addrs[0];
				if (!emailRe.test(candidate)) return null;
				if (candidate === toAddress) return null; // 信头信封一致，第 1 步信封映射已经够用
				if (emailUtils.getDomain(candidate) === emailUtils.getDomain(toAddress)) return null; // 站内邮箱不是客户
				if (candidate === fromAddressLower) return null; // 不转回给发件人自己
				if (!senderAllowed()) return null; // 发件人不在白名单里
				if (!Object.prototype.hasOwnProperty.call(forwardMap, candidate)) return null; // 不是映射表里的 key，轮到第 3 步判断
				const mapped = forwardMap[candidate];
				if (!mapped || mapped === candidate) return null; // 保存时已校验左右不同，这里再防一次
				return mapped;
			};

			// (3) 自动识别直转（不变）：从信头 To 里取唯一一个外部客户地址，直接转给这个人本人。
			const detectHeaderTarget = () => {
				if (!autoDetectOn) return null;
				const addrs = [...new Set(
					(Array.isArray(email.to) ? email.to : [])
						.map(item => String(item?.address || '').trim().toLowerCase())
						.filter(a => a)
				)];
				if (addrs.length !== 1) return null; // 0 个或多个收件人：分不清转给谁，不转
				const candidate = addrs[0];
				if (!emailRe.test(candidate)) return null;
				if (candidate === toAddress) return null; // 信头信封一致，没有识别的意义
				if (emailUtils.getDomain(candidate) === emailUtils.getDomain(toAddress)) return null; // 站内邮箱不是客户
				if (candidate === fromAddressLower) return null; // 不转回给发件人自己
				if (Object.values(forwardMap).includes(candidate)) return null; // 已是某映射行的客户，防止绕回重发
				if (!senderAllowed()) return null; // 发件人不在白名单里
				return candidate;
			};

			// 优先级：(1) 信封映射 > (2) 信头映射 > (3) 自动识别直转。
			let target = forwardMap[toAddress] || null;
			let targetSource = target ? '信封映射' : null;
			if (!target) {
				target = detectHeaderMappedTarget();
				if (target) targetSource = '信头映射';
			}
			if (!target) {
				target = detectHeaderTarget();
				if (target) targetSource = '自动识别直转';
			}

			// 原收件人：信头 To 恰好 1 个地址时用它，否则用信封收件人 message.to。
			// 自动识别没配映射、也没有白名单限制时，很容易把"信头本人"算成 target，
			// 结果变成拿这封信的原收件人转给它自己——不是真的转发，必须拦住。
			const headerToAddrs = [...new Set(
				(Array.isArray(email.to) ? email.to : [])
					.map(item => String(item?.address || '').trim().toLowerCase())
					.filter(a => a)
			)];
			const originalRecipient = headerToAddrs.length === 1 ? headerToAddrs[0] : toAddress;

			if (target && String(target).toLowerCase() === originalRecipient) {
				// 目标和原收件人是同一个地址：自己转给自己，没意义，只记日志不发信。
				console.log(`自定义转发跳过：目标与原收件人相同（自转） ${originalRecipient}`);
			} else if (target && fromAddressLower !== String(target).toLowerCase() && !subject.startsWith('[转发]')) {
				// 发信身份固定用 Resend 里已验证过的域名和地址（bxkj@arlenedesigns.com），
				// 不按信封收件人 toAddress 的域名去找 Token——否则"全部邮件"里能看到、但不是 arlenedesigns.com
				// 域名下的信（比如 shenzhen@bxkj.edu.kg）会因为那个域名没在 Resend 验证过，
				// 在这里直接被跳过，不管映射表里有没有配这一行、也不管自动识别判没判定。
				const FORWARD_SENDER = 'bxkj@arlenedesigns.com';
				const tokens = typeof resendTokens === 'string' ? JSON.parse(resendTokens) : (resendTokens || {});
				const senderDomain = emailUtils.getDomain(FORWARD_SENDER);
				const resendToken = tokens[senderDomain];

				if (!resendToken) {
					console.error(`自定义转发跳过：发信域名 ${senderDomain} 没有 Resend Token`);
				} else {
					let html = emailRow.content || email.text || '';
					let text = emailRow.text || '';

					// 原收件人提示：只要原收件人和固定发信身份（FORWARD_SENDER）不一样就要提示——
					// 因为发信人现在固定是 bxkj@arlenedesigns.com，读者不看这行就无法知道这封信
					// 其实是别的邮箱/域名收到的。originalRecipient 已经在上面算好了，直接用。
					const showOriginalRecipient = originalRecipient !== FORWARD_SENDER;
					if (showOriginalRecipient) {
						text = `原收件人：${originalRecipient}\n经 ${toAddress} 转发给 ${target}\n---\n${text || ''}`;
						html = `<p>原收件人：${originalRecipient}；经 ${toAddress} 转发给 ${target}</p><hr/>${html || ''}`;
					}

					if (attachments.length > 0) {
						const note = `\n\n[提示] 原邮件含 ${attachments.length} 个附件，未随本次转发发送，请登录 Cloud Mail 查看原文。`;
						text = (text || '') + note;
						html = (html || '') + `<p>${note.trim()}</p>`;
					}

					const result = await emailService.sendByResend(resendToken, {
						name: toName || emailUtils.getName(FORWARD_SENDER),
						accountEmail: FORWARD_SENDER,
						receiveEmail: [target],
						ccEmail: [],
						bccEmail: [],
						subject: showOriginalRecipient ? `[转发] [${originalRecipient}] ${subject}` : `[转发] ${subject}`,
						text,
						html,
						attachments: [],
						replyTo: fromAddress || undefined,
					});

					if (result?.error) {
						console.error(`自定义转发失败（${targetSource}） ${toAddress} -> ${target}：`, result.error);
					} else {
						console.log(`自定义转发成功（${targetSource}） ${toAddress} -> ${target}，id=${result?.data?.id || ''}`);
					}
				}
			}
		} catch (e) {
			// 转发失败绝不抛错：原信已经存库，抛错会让收信处理器整体报错。
			console.error('自定义转发异常：', e);
		}

		if (ruleType === settingConst.ruleType.RULE) {
			if (!emailService.matchForwardRule({
				ruleEmail,
				userEmail: userRow?.email
			})) {
				return;
			}
		}

		//转发到TG
		if (tgBotStatus === settingConst.tgBotStatus.OPEN && tgChatId) {
			await telegramService.sendEmailToBot({ env }, emailRow)
		}

		//转发到其他邮箱
		if (forwardStatus === settingConst.forwardStatus.OPEN && forwardEmail) {

			const emails = forwardEmail.split(',');

			await Promise.all(emails.map(async email => {

				try {
					await message.forward(email);
				} catch (e) {
					console.error(`转发邮箱 ${email} 失败：`, e);
				}

			}));

		}

		//转发到 Webhook
		if (webhookStatus === settingConst.webhookStatus.OPEN && webhookUrl) {
			await webhookService.sendEmail({ env }, emailRow, webhookUrl, webhookRetry, webhookSecret);
		}

	} catch (e) {
		console.error('邮件接收异常: ', e);
		throw e
	}
}

function checkBlock(blackSubjectStr, blackContentStr, blackFromStr, email) {

	const blackFromList = blackFromStr ? blackFromStr.split(',') : []
	const blackContentList = blackContentStr ? blackContentStr.split(',') : []
	const blackSubjectList = blackSubjectStr ? blackSubjectStr.split(',') : []

	for (const blackSubject of blackSubjectList) {
		if (email.subject?.includes(blackSubject)) {
			return true
		}
	}

	for (const blackContent of blackContentList) {
		if (email.html?.includes(blackContent) || email.text?.includes(blackContent)) {
			return true
		}
	}

	for (const blackFrom of blackFromList) {
		if (email.from.address === blackFrom || emailUtils.getDomain(email.from.address) === blackFrom) {
			return true
		}
	}

	return false

}