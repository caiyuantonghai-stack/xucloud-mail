import KvConst from '../const/kv-const';
import setting from '../entity/setting';
import orm from '../entity/orm';
import {settingConst, verifyRecordType} from '../const/entity-const';
import fileUtils from '../utils/file-utils';
import r2Service from './r2-service';
import constant from '../const/constant';
import BizError from '../error/biz-error';
import {t} from '../i18n/i18n'
import verifyRecordService from './verify-record-service';
import userContext from '../security/user-context';
import domainUtils from '../utils/domain-uitls';

const settingService = {

	async refresh(c) {
		const settingRow = await orm(c).select().from(setting).get();
		settingRow.resendTokens = JSON.parse(settingRow.resendTokens);
		try {
			settingRow.resendForwardMap = settingRow.resendForwardMap ? JSON.parse(settingRow.resendForwardMap) : {};
		} catch (e) {
			settingRow.resendForwardMap = {};
		}
		if (!settingRow.resendForwardMap || typeof settingRow.resendForwardMap !== 'object' || Array.isArray(settingRow.resendForwardMap)) {
			settingRow.resendForwardMap = {};
		}
		settingRow.resendAutoDetect = settingRow.resendAutoDetect === 0 || settingRow.resendAutoDetect === '0' ? 0 : 1;
		settingRow.resendAutoDetectAllowFrom = typeof settingRow.resendAutoDetectAllowFrom === 'string'
			? settingRow.resendAutoDetectAllowFrom
			: '';
		settingRow.r2Domain = '';
		c.set('setting', settingRow);
		await c.env.kv.put(KvConst.SETTING, JSON.stringify(settingRow));
	},

	async query(c) {

		if (c.get?.('setting')) {
			return c.get('setting')
		}

		const setting = await c.env.kv.get(KvConst.SETTING, { type: 'json' });

		if (!setting) {
			throw new BizError('数据库未初始化 Database not initialized.');
		}

		let domainList = c.env.domain;

		if (typeof domainList === 'string') {
			try {
				domainList = JSON.parse(domainList)
			} catch (error) {
				throw new BizError(t('notJsonDomain'));
			}
		}

		if (!c.env.domain) {
			throw new BizError(t('noDomainVariable'));
		}

		domainList = domainList.map(item => '@' + item);
		setting.domainList = domainList;

		let projectLink = c.env.project_link;
		if (typeof projectLink === 'string' && projectLink === 'false') {
			projectLink = false
		} else if (projectLink === false) {
			projectLink = false
		} else {
			projectLink = true
		}

		setting.projectLink = projectLink;
		setting.loginVerify ??= settingConst.loginVerify.CLOSE;
		setting.loginVerifyCount ??= 1;

		setting.emailPrefixFilter = setting.emailPrefixFilter.split(",").filter(Boolean);
		setting.autoRefresh = Number(setting.autoRefresh) === 1 ? 1 : 2; // 1 关闭，2 开启

		c.set?.('setting', setting);
		return setting;
	},

	async get(c) {

		const [settingRow, recordList] = await Promise.all([
			await this.query(c),
			verifyRecordService.selectListByIP(c)
		]);

		settingRow.secretKey = settingRow.secretKey ? `${settingRow.secretKey.slice(0, 6)}******` : null;

		Object.keys(settingRow.resendTokens).forEach(key => {
			settingRow.resendTokens[key] = `${settingRow.resendTokens[key].slice(0, 12)}******`;
		});

		if (!settingRow.resendForwardMap || typeof settingRow.resendForwardMap !== 'object') {
			settingRow.resendForwardMap = {};
		}
		if (settingRow.resendAutoDetect !== 0 && settingRow.resendAutoDetect !== 1) {
			settingRow.resendAutoDetect = 1;
		}
		if (typeof settingRow.resendAutoDetectAllowFrom !== 'string') {
			settingRow.resendAutoDetectAllowFrom = '';
		}

		settingRow.s3AccessKey = settingRow.s3AccessKey ? `${settingRow.s3AccessKey.slice(0, 12)}******` : null;
		settingRow.s3SecretKey = settingRow.s3SecretKey ? `${settingRow.s3SecretKey.slice(0, 12)}******` : null;
		settingRow.tgBotToken = settingRow.tgBotToken ? `${settingRow.tgBotToken.slice(0, 20)}******` : null;
		settingRow.hasR2 = !!c.env.r2
		settingRow.hasCfEmail = !!c.env.email

		let regVerifyOpen = false
		let addVerifyOpen = false
		let loginVerifyOpen = false

		recordList.forEach(row => {
			if (row.type === verifyRecordType.REG) {
				regVerifyOpen = row.count >= settingRow.regVerifyCount
			}
			if (row.type === verifyRecordType.ADD) {
				addVerifyOpen = row.count >= settingRow.addVerifyCount
			}
			if (row.type === verifyRecordType.LOGIN) {
				loginVerifyOpen = row.count >= settingRow.loginVerifyCount
			}
		})

		settingRow.regVerifyOpen = regVerifyOpen
		settingRow.addVerifyOpen = addVerifyOpen
		settingRow.loginVerifyOpen = loginVerifyOpen

		settingRow.storageType = await r2Service.storageType(c);

		return settingRow;
	},

	async set(c, params) {
		const settingData = await this.query(c);
		let resendTokens = { ...settingData.resendTokens, ...params.resendTokens };
		Object.keys(resendTokens).forEach(domain => {
			if (!resendTokens[domain]) delete resendTokens[domain];
		});

		if (Array.isArray(params.emailPrefixFilter)) {
			params.emailPrefixFilter = params.emailPrefixFilter + '';
		}

		if (Array.isArray(params.aiCodeFilter)) {
			params.aiCodeFilter = params.aiCodeFilter + '';
		}

		if (params.webhookUrl !== undefined) {
			params.webhookUrl = domainUtils.toOssDomain(params.webhookUrl) || '';
		}

		if (params.resendForwardMap !== undefined) {
			params.resendForwardMap = normalizeResendForwardMap(params.resendForwardMap);
		}
		if (params.resendAutoDetect !== undefined) {
			params.resendAutoDetect = (params.resendAutoDetect === 0 || params.resendAutoDetect === '0' || params.resendAutoDetect === false) ? 0 : 1;
		}
		if (params.resendAutoDetectAllowFrom !== undefined) {
			params.resendAutoDetectAllowFrom = normalizeAutoDetectAllowFrom(params.resendAutoDetectAllowFrom);
		}
		params.resendTokens = JSON.stringify(resendTokens);

		if (params.autoRefresh !== undefined) {
			params.autoRefresh = Number(params.autoRefresh) === 1 ? 1 : 2;
		}

		if (params.loginVerifyCount !== undefined && (!Number.isSafeInteger(params.loginVerifyCount) || params.loginVerifyCount < 1)) {
			params.loginVerifyCount = 1;
		}

		await orm(c).update(setting).set({ ...params }).returning().get();
		await this.refresh(c);
	},

	async deleteBackground(c) {

		const { background } = await this.query(c);
		if (!background) return

		if (background.startsWith('http')) {
			await orm(c).update(setting).set({ background: '' }).run();
			await this.refresh(c)
			return;
		}

		if (background) {
			await r2Service.delete(c,background)
			await orm(c).update(setting).set({ background: '' }).run();
			await this.refresh(c)
		}
	},

	async setBackground(c, params) {

		let { background } = params

		await this.deleteBackground(c);

		if (background && !background.startsWith('http')) {

			const file = fileUtils.base64ToFile(background)

			const arrayBuffer = await file.arrayBuffer();
			background = constant.BACKGROUND_PREFIX + await fileUtils.getBuffHash(arrayBuffer) + fileUtils.getExtFileName(file.name);


			await r2Service.putObj(c, background, arrayBuffer, {
				contentType: file.type,
				cacheControl: `public, max-age=31536000, immutable`,
				contentDisposition: `inline; filename="${file.name}"`
			});

		}

		await orm(c).update(setting).set({ background }).run();
		await this.refresh(c);
		return background;
	},


	async setBlacklist(c, params) {
		const { blackSubject, blackContent, blackFrom  } = params
		await orm(c).update(setting).set({ blackSubject, blackContent, blackFrom }).run();
		await this.refresh(c);
		return this.get(c);
	},

	async websiteConfig(c) {

		const settingRow = await this.get(c);
		const token = await userContext.getToken(c);

		return {
			register: settingRow.register,
			title: settingRow.title,
			manyEmail: settingRow.manyEmail,
			addEmail: settingRow.addEmail,
			autoRefresh: settingRow.autoRefresh,
			addEmailVerify: settingRow.addEmailVerify,
			registerVerify: settingRow.registerVerify,
			loginVerify: settingRow.loginVerify,
			send: settingRow.send,
			r2Domain: settingRow.r2Domain,
			siteKey: settingRow.siteKey,
			background: settingRow.background,
			loginOpacity: settingRow.loginOpacity,
			domainList: settingRow.loginDomain === 1 && !token ? [] : settingRow.domainList,
			regKey: settingRow.regKey,
			regVerifyOpen: settingRow.regVerifyOpen,
			addVerifyOpen: settingRow.addVerifyOpen,
			loginVerifyOpen: settingRow.loginVerifyOpen,
			noticeTitle: settingRow.noticeTitle,
			noticeContent: settingRow.noticeContent,
			noticeType: settingRow.noticeType,
			noticeDuration: settingRow.noticeDuration,
			noticePosition: settingRow.noticePosition,
			noticeWidth: settingRow.noticeWidth,
			noticeOffset: settingRow.noticeOffset,
			notice: settingRow.notice,
			loginDomain: settingRow.loginDomain,
			linuxdoClientId: settingRow.linuxdoClientId,
			linuxdoSwitch: settingRow.linuxdoSwitch,
			githubClientId: settingRow.githubClientId,
			githubSwitch: settingRow.githubSwitch,
			googleClientId: settingRow.googleClientId,
			googleSwitch: settingRow.googleSwitch,
			minEmailPrefix: settingRow.minEmailPrefix,
			projectLink: settingRow.projectLink
		};
	},

};

// Resend 自动转发映射归一化：对象或 JSON 字符串 -> 规范化的 JSON 字符串。
// 键（域名邮箱）和值（客户邮箱）一律小写去空格；格式不对直接抛错，前端会显示错误，不会把脏数据写进库。
function normalizeResendForwardMap(value) {
	let obj = {};
	if (typeof value === 'string') {
		try {
			obj = value ? JSON.parse(value) : {};
		} catch (e) {
			throw new BizError('Resend 自动转发映射格式错误');
		}
	} else if (value && typeof value === 'object' && !Array.isArray(value)) {
		obj = value;
	} else if (value === null || value === undefined) {
		obj = {};
	} else {
		throw new BizError('Resend 自动转发映射格式错误');
	}
	const emailRe = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
	const out = {};
	for (const [key, val] of Object.entries(obj)) {
		const from = String(key).trim().toLowerCase();
		const to = String(val || '').trim().toLowerCase();
		if (!from && !to) continue;
		if (!emailRe.test(from) || !emailRe.test(to)) {
			throw new BizError(`Resend 自动转发映射邮箱格式错误：${from} -> ${to}`);
		}
		if (from === to) continue;
		out[from] = to;
	}
	return JSON.stringify(out);
}

// 自动识别白名单归一化：字符串（逗号分隔）或数组 -> 规范化的逗号分隔字符串。
// 每一项只接受两种写法：完整邮箱（user@domain.com）或域名（@domain.com 或 domain.com）。
// 格式不对直接抛错，前端会显示错误，不会把脏数据写进库。
function normalizeAutoDetectAllowFrom(value) {
	const list = Array.isArray(value) ? value : String(value || '').split(',');
	const emailRe = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
	const domainRe = /^[a-z0-9.-]+\.[a-z]{2,}$/;
	const out = [];
	for (const raw of list) {
		const item = String(raw || '').trim().toLowerCase();
		if (!item) continue;
		if (item.startsWith('@')) {
			const domain = item.slice(1);
			if (!domainRe.test(domain)) throw new BizError(`自动识别白名单格式错误：${item}`);
			if (!out.includes(item)) out.push(item);
		} else if (item.includes('@')) {
			if (!emailRe.test(item)) throw new BizError(`自动识别白名单格式错误：${item}`);
			if (!out.includes(item)) out.push(item);
		} else {
			if (!domainRe.test(item)) throw new BizError(`自动识别白名单格式错误：${item}`);
			const withAt = `@${item}`;
			if (!out.includes(withAt)) out.push(withAt);
		}
	}
	return out.join(',');
}

export default settingService;
