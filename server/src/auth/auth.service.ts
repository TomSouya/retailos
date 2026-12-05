import {
  BadRequestException,
  Injectable,
  OnModuleInit,
  UnauthorizedException,
} from '@nestjs/common'
import { InjectRepository } from '@nestjs/typeorm'
import { JwtService } from '@nestjs/jwt'
import { Repository } from 'typeorm'
import * as bcrypt from 'bcryptjs'
import { randomUUID } from 'node:crypto'
import { RoleEntity } from '../database/entities/role.entity'
import { UserEntity } from '../database/entities/user.entity'
import {
  effectivePermissions,
  scopeTypeOf,
} from '../domain/permissions'
import { Actor, RoleKey } from '../domain/types'
import { PermissionService } from './permission.service'

const DEMO_PASSWORD = 'retailos123'
const MAX_LOGIN_ATTEMPTS = 5
const LOCK_MINUTES = 15

const ROLE_SEED = [
  {
    key: 'owner',
    name: '企业老板',
    builtin: 1,
    scopeType: 'global',
    description: '全局经营数据、跨区域对比与关键审批',
  },
  {
    key: 'regional_manager',
    name: '区域经理',
    builtin: 1,
    scopeType: 'region',
    description: '区域经营、门店异常与补货审批',
  },
  {
    key: 'store_manager',
    name: '店长',
    builtin: 1,
    scopeType: 'store',
    description: '本店经营、库存预警与补货发起',
  },
  {
    key: 'warehouse',
    name: '仓库管理员',
    builtin: 1,
    scopeType: 'region',
    description: '库存、出入库与采购到货验收',
  },
  {
    key: 'super_admin',
    name: '超级管理员',
    builtin: 1,
    scopeType: 'global',
    description: '系统配置、账号与角色、审计，业务模块只读',
  },
  {
    key: 'cashier',
    name: '收银员',
    builtin: 1,
    scopeType: 'store',
    description: '本店订单、退款申请与会员登记',
  },
  {
    key: 'buyer',
    name: '采购员',
    builtin: 1,
    scopeType: 'global',
    description: '采购单、供应商维护与到货跟进',
  },
]

const USER_SEED = [
  {
    username: 'owner',
    name: '陈星',
    roleKey: 'owner',
    region: '全国',
    storeId: null,
    scope: '全国 50 家门店',
  },
  {
    username: 'regional',
    name: '林悦',
    roleKey: 'regional_manager',
    region: '华东',
    storeId: null,
    scope: '华东区 · 12 家门店',
  },
  {
    username: 'store',
    name: '周然',
    roleKey: 'store_manager',
    region: '华东',
    storeId: 'S001',
    scope: '星辰生活 · 静安店',
  },
  {
    username: 'warehouse',
    name: '顾岩',
    roleKey: 'warehouse',
    region: '华东',
    storeId: null,
    scope: '华东中心仓',
  },
  {
    username: 'superadmin',
    name: '苏牧',
    roleKey: 'super_admin',
    region: '全国',
    storeId: null,
    scope: '系统管理 · 全国',
  },
  {
    username: 'cashier',
    name: '许宁',
    roleKey: 'cashier',
    region: '华东',
    storeId: 'S003',
    scope: '星辰生活 · 浦东店',
  },
  {
    username: 'buyer',
    name: '程野',
    roleKey: 'buyer',
    region: '全国',
    storeId: null,
    scope: '全国采购',
  },
]

@Injectable()
export class AuthService implements OnModuleInit {
  constructor(
    @InjectRepository(UserEntity)
    private readonly usersRepository: Repository<UserEntity>,
    @InjectRepository(RoleEntity)
    private readonly rolesRepository: Repository<RoleEntity>,
    private readonly jwtService: JwtService,
    private readonly permissionService: PermissionService,
  ) {}

  async onModuleInit() {
    // 增量补种：只补缺失的角色/账号，不覆盖已存在的密码与自定义配置。
    // 早期实现是「表为空才种」，导致新增角色无法进入已上线的库。
    const existingRoles = await this.rolesRepository.find()
    const knownRoleKeys = new Set(existingRoles.map((role) => role.key))
    const missingRoles = ROLE_SEED.filter((role) => !knownRoleKeys.has(role.key))
    if (missingRoles.length) {
      await this.rolesRepository.save(
        missingRoles.map((role) => this.rolesRepository.create(role)),
      )
    }

    const existingUsers = await this.usersRepository.find()
    const knownUsernames = new Set(existingUsers.map((user) => user.username))
    const missingUsers = USER_SEED.filter(
      (user) => !knownUsernames.has(user.username),
    )
    if (missingUsers.length) {
      const passwordHash = await bcrypt.hash(DEMO_PASSWORD, 10)
      await this.usersRepository.save(
        missingUsers.map((user) =>
          this.usersRepository.create({
            id: randomUUID(),
            username: user.username,
            passwordHash,
            name: user.name,
            roleKey: user.roleKey,
            region: user.region,
            storeId: user.storeId,
            scope: user.scope,
            status: 'active',
            tokenVersion: 0,
            lastLoginAt: null,
            createdAt: new Date(),
          }),
        ),
      )
    }

    await this.permissionService.reload()
  }

  async login(username: string, password: string) {
    if (!username || !password) {
      throw new BadRequestException('用户名和密码不能为空')
    }

    const user = await this.usersRepository.findOne({
      where: { username },
    })
    if (!user) throw new UnauthorizedException('用户名或密码错误')

    // 停用、锁定与密码错误对外使用同一提示，避免账号枚举；状态仅记录在服务端
    if (user.status === 'disabled') {
      throw new UnauthorizedException('用户名或密码错误')
    }

    const now = Date.now()
    const lockedUntil = user.lockedUntil
      ? new Date(user.lockedUntil).getTime()
      : 0
    if (lockedUntil > now) {
      throw new UnauthorizedException('用户名或密码错误')
    }
    if (lockedUntil && lockedUntil <= now) {
      user.failedLoginAttempts = 0
      user.lockedUntil = null
    }

    const valid = await bcrypt.compare(password, user.passwordHash)
    if (!valid) {
      const attempts = Number(user.failedLoginAttempts || 0) + 1
      if (attempts >= MAX_LOGIN_ATTEMPTS) {
        user.failedLoginAttempts = 0
        user.lockedUntil = new Date(
          Date.now() + LOCK_MINUTES * 60000,
        )
        await this.usersRepository.save(user)
        throw new UnauthorizedException('用户名或密码错误')
      }
      user.failedLoginAttempts = attempts
      await this.usersRepository.save(user)
      throw new UnauthorizedException('用户名或密码错误')
    }

    user.lastLoginAt = new Date()
    user.failedLoginAttempts = 0
    user.lockedUntil = null
    await this.usersRepository.save(user)

    const role = await this.rolesRepository.findOne({
      where: { key: user.roleKey },
    })

    const actor: Actor = {
      key: user.roleKey as RoleKey,
      label: role?.name || user.roleKey,
      name: user.name,
      region: user.region,
      storeId: user.storeId,
      scope: user.scope,
    }

    const token = await this.jwtService.signAsync({
      sub: user.id,
      username: user.username,
      ver: user.tokenVersion || 0,
      typ: 'access',
      actor,
    })
    // refresh token 只用于换新 access token，有效期更长；guard 会拒绝它直接访问业务接口
    const refreshToken = await this.jwtService.signAsync(
      {
        sub: user.id,
        username: user.username,
        ver: user.tokenVersion || 0,
        typ: 'refresh',
      },
      { expiresIn: this.refreshTtl as any },
    )

    return {
      token,
      refreshToken,
      user: {
        ...actor,
        username: user.username,
        scopeType: scopeTypeOf(user.roleKey),
        permissions: effectivePermissions(user.roleKey),
      },
    }
  }

  private get refreshTtl() {
    return process.env.JWT_REFRESH_EXPIRES_IN || '7d'
  }

  /** 用 refresh token 换取新的 access token；令牌类型必须匹配 */
  async refresh(refreshToken: string) {
    if (!refreshToken) {
      throw new UnauthorizedException('缺少刷新令牌')
    }
    let payload: any
    try {
      payload = await this.jwtService.verifyAsync(refreshToken)
    } catch {
      throw new UnauthorizedException('刷新令牌无效或已过期')
    }
    if (payload.typ !== 'refresh') {
      throw new UnauthorizedException('令牌类型不正确')
    }

    const user = await this.usersRepository.findOne({
      where: { id: payload.sub },
    })
    if (!user || user.status === 'disabled') {
      throw new UnauthorizedException('账号已被停用，请联系企业管理员')
    }
    if (Number(payload.ver || 0) !== Number(user.tokenVersion || 0)) {
      throw new UnauthorizedException('登录状态已失效，请重新登录')
    }

    const role = await this.rolesRepository.findOne({
      where: { key: user.roleKey },
    })
    const actor: Actor = {
      key: user.roleKey as RoleKey,
      label: role?.name || user.roleKey,
      name: user.name,
      region: user.region,
      storeId: user.storeId,
      scope: user.scope,
    }
    const token = await this.jwtService.signAsync({
      sub: user.id,
      username: user.username,
      ver: user.tokenVersion || 0,
      typ: 'access',
      actor,
    })
    return {
      token,
      user: {
        ...actor,
        username: user.username,
        scopeType: scopeTypeOf(user.roleKey),
        permissions: effectivePermissions(user.roleKey),
      },
    }
  }

  /**
   * 登出：把 token_version 加一，所有已签发的 access / refresh token 立即失效。
   * 仅清前端本地状态是不够的——令牌在过期前仍然可用。
   */
  async logout(userId: string) {
    const user = await this.usersRepository.findOne({ where: { id: userId } })
    if (!user) return { ok: true }
    user.tokenVersion = Number(user.tokenVersion || 0) + 1
    await this.usersRepository.save(user)
    return { ok: true }
  }
}
