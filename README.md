<div align="center">

# 🕌 Rihal | رحال

### منصة SaaS متعددة المستأجرين لإدارة عمليات وكالات الحج والعمرة

**Multi-tenant SaaS platform for Hajj and Umrah agency operations**

[![TypeScript](https://img.shields.io/badge/TypeScript-5.9-blue)](https://www.typescriptlang.org/)
[![Next.js](https://img.shields.io/badge/Next.js-15-black)](https://nextjs.org/)
[![NestJS](https://img.shields.io/badge/NestJS-11-red)](https://nestjs.com/)
[![Prisma](https://img.shields.io/badge/Prisma-6-2D3748)](https://www.prisma.io/)
[![PostgreSQL](https://img.shields.io/badge/PostgreSQL-16-336791)](https://www.postgresql.org/)

</div>

---

## 🎯 المشكلة التي يحلها

وكالات الحج والعمرة تدير مواسمها عبر واتساب وجداول Excel. هذا يسبب أخطاء وفقدان معلومات وإهدار ساعات.

**Rihal** يبني الطبقة التشغيلية المفقودة: إدارة المعتمرين، المجموعات، الوثائق، والفوترة.

---

## 🏗️ المعمارية التقنية

| الطبقة | التقنية |
| :--- | :--- |
| Frontend | Next.js (مخطط — لم يُبنَ بعد؛ انظر `docs/architecture/frontend-strategy.md`) |
| Backend | NestJS 11 + TypeScript |
| Database | PostgreSQL 16 (Neon) + RLS (مفعّلة على كل جداول المستأجرين) |
| ORM | Prisma 6 |
| Cache/Queue | غير مفعّلة بعد (Phase 0) |
| Auth | JWT + refresh rotation (NestJS، لا Auth.js) |
| Monorepo | Turborepo + pnpm |

---

## 🚀 البدء السريع

```bash
git clone https://github.com/mamourgroupe-ctrl/rihal.git
cd rihal
pnpm install
cp .env.example .env
pnpm db:generate
pnpm --filter @rihal/database db:push
pnpm dev
```

### تخزين المستندات (R2)

الملفات الخاصة محفوظة في Cloudflare R2 بوصفه Bucketًا خاصًا — لا روابط
عامة أبدًا؛ الواجهة تتلقى روابط موقّعة قصيرة العمر من الـAPI فقط بعد
التحقق من المستأجر والصلاحيات. بدون إعداد `R2_*` يعمل الـAPI محليًا
بمزود ذاكرة وهمي للاختبارات والتطوير (لا يُستخدم في الإنتاج، حيث يُرفض
التشغيل بدون إعداد كامل). التفاصيل: `docs/deployment/cloudflare-r2.md`
وقرار `docs/adr/0007-cloudflare-r2-private-document-storage.md`.

---

## 🗺️ خارطة الطريق

- [x] Monorepo + Turborepo
- [x] Prisma Schema (12 نموذجًا)
- [x] Neon PostgreSQL
- [x] RLS Policies
- [x] NestJS API (مصادقة وصحة — وحدات تحكم المجال في Phase 1)
- [ ] Next.js Frontend
- [ ] إدارة المعتمرين

---

## 📄 الرخصة

Proprietary © 2026 Mamourgroupe