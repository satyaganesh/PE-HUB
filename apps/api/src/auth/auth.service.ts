import { Injectable, UnauthorizedException, ConflictException } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { PrismaService } from '../prisma/prisma.service';
import * as argon2 from 'argon2';
import { RegisterDto, LoginDto } from './dto/auth.dto';
import * as crypto from 'crypto';

@Injectable()
export class AuthService {
  constructor(private prisma: PrismaService, private jwt: JwtService) {}

  async register(dto: RegisterDto) {
    const existing = await this.prisma.user.findUnique({ where: { email: dto.email } });
    if (existing) throw new ConflictException('Email already registered');
    const passwordHash = await argon2.hash(dto.password);
    const user = await this.prisma.user.create({ data: { email: dto.email, passwordHash, name: dto.name } });
    const accessToken = this.jwt.sign({ sub: user.id, email: user.email }, { expiresIn: '15m' });
    const refreshToken = crypto.randomBytes(40).toString('hex');
    const refreshTokenHash = await argon2.hash(refreshToken);
    await this.prisma.user.update({ where: { id: user.id }, data: { refreshTokenHash, refreshTokenConsumed: false } });
    return { accessToken, refreshToken, user: { id: user.id, email: user.email, name: user.name } };
  }

  async login(dto: LoginDto) {
    const user = await this.prisma.user.findUnique({ where: { email: dto.email } });
    if (!user) throw new UnauthorizedException('Invalid credentials');
    const valid = await argon2.verify(user.passwordHash, dto.password);
    if (!valid) throw new UnauthorizedException('Invalid credentials');
    const accessToken = this.jwt.sign({ sub: user.id, email: user.email }, { expiresIn: '15m' });
    const refreshToken = crypto.randomBytes(40).toString('hex');
    const refreshTokenHash = await argon2.hash(refreshToken);
    await this.prisma.user.update({ where: { id: user.id }, data: { refreshTokenHash, refreshTokenConsumed: false, previousRefreshTokenHash: null } });
    return { accessToken, refreshToken, user: { id: user.id, email: user.email, name: user.name } };
  }

  async refresh(refreshToken: string) {
    const users = await this.prisma.user.findMany({ where: { refreshTokenHash: { not: null } } });
    let user = null;
    let isReuse = false;
    for (const u of users) {
      if (u.refreshTokenHash && (await argon2.verify(u.refreshTokenHash, refreshToken))) {
        user = u;
        break;
      }
      if (u.previousRefreshTokenHash && (await argon2.verify(u.previousRefreshTokenHash, refreshToken))) {
        user = u;
        isReuse = true;
        break;
      }
    }
    if (!user) throw new UnauthorizedException('Invalid refresh token');
    if (isReuse) {
      await this.prisma.user.update({ where: { id: user.id }, data: { refreshTokenHash: null, previousRefreshTokenHash: null } });
      throw new UnauthorizedException('Refresh token reuse detected');
    }
    // atomic consume
    const consumed = await this.prisma.user.updateMany({
      where: { id: user.id, refreshTokenHash: user.refreshTokenHash, refreshTokenConsumed: false },
      data: { refreshTokenConsumed: true },
    });
    if (consumed.count !== 1) {
      throw new UnauthorizedException('Refresh token already used');
    }
    const newRefreshToken = crypto.randomBytes(40).toString('hex');
    const newHash = await argon2.hash(newRefreshToken);
    await this.prisma.user.update({ where: { id: user.id }, data: { previousRefreshTokenHash: user.refreshTokenHash, refreshTokenHash: newHash, refreshTokenConsumed: false } });
    const accessToken = this.jwt.sign({ sub: user.id, email: user.email }, { expiresIn: '15m' });
    return { accessToken, refreshToken: newRefreshToken };
  }

  async logout(userId: string) {
    await this.prisma.user.update({ where: { id: userId }, data: { refreshTokenHash: null, previousRefreshTokenHash: null, refreshTokenConsumed: true } });
    return { success: true };
  }

  async me(userId: string) {
    const user = await this.prisma.user.findUnique({ where: { id: userId } });
    if (!user) throw new UnauthorizedException();
    return { id: user.id, email: user.email, name: user.name };
  }
}
