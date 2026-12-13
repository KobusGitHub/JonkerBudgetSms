import { initializeApp, getApps } from "firebase-admin/app";
import { getFirestore } from "firebase-admin/firestore";

/**
 * Data layer: Firestore reads for one user's budget.
 *
 * SECURITY RULE: firebase-admin ignores Firestore security rules, so this file
 * is the only thing standing between one user and another user's data.
 * Every query MUST filter on shareToken == ctx.uid, and ctx.uid must only ever
 * come from the verified login (never from tool arguments Claude sends).
 */

if (getApps().length === 0) initializeApp();
const db = () => getFirestore();

export const MONTHS = [
    "January", "February", "March", "April", "May", "June",
    "July", "August", "September", "October", "November", "December",
] as const;
export type MonthName = (typeof MONTHS)[number];

export interface UserContext {
    uid: string;
    email?: string;
}

export interface Period {
    year: number;
    month: MonthName;
}

interface Category {
    guidId: string;
    categoryName: string;
    budget: number;
    isDeleted: boolean;
    isFavourite: boolean;
}

interface Expense {
    guidId: string;
    categoryGuidId: string;
    comment: string;
    expenseValue: number;
    recordDate: string;
    month: string;
    year: number;
}

const round2 = (n: number) => Math.round(n * 100) / 100;

/** Current month in South African time, used when Claude doesn't name a month. */
export function currentPeriod(): Period {
    const parts = new Intl.DateTimeFormat("en-ZA", {
        timeZone: "Africa/Johannesburg", year: "numeric", month: "numeric",
    }).formatToParts(new Date());
    const year = Number(parts.find(p => p.type === "year")!.value);
    const monthIndex = Number(parts.find(p => p.type === "month")!.value) - 1;
    return { year, month: MONTHS[monthIndex] };
}

export function resolvePeriod(year?: number, month?: MonthName): Period {
    const now = currentPeriod();
    return { year: year ?? now.year, month: month ?? now.month };
}

/** Step back `n` months from a period (n=1 gives the month before). */
export function shiftPeriod(p: Period, n: number): Period {
    const index = p.year * 12 + MONTHS.indexOf(p.month) - n;
    return { year: Math.floor(index / 12), month: MONTHS[((index % 12) + 12) % 12] };
}

// ---------- raw reads (all filtered by shareToken) ----------

async function readCategories(ctx: UserContext, includeDeleted: boolean): Promise<Category[]> {
    let q = db().collection("category").where("shareToken", "==", ctx.uid);
    if (!includeDeleted) q = q.where("isDeleted", "==", false);
    const snap = await q.get();
    return snap.docs.map(d => {
        const c = d.data();
        return {
            guidId: d.id,
            categoryName: String(c.categoryName ?? ""),
            budget: Number(c.budget) || 0,
            isDeleted: c.isDeleted === true,
            isFavourite: c.isFavourite === true,
        };
    });
}

async function readExpenses(ctx: UserContext, p: Period): Promise<Expense[]> {
    const snap = await db().collection("expense")
        .where("shareToken", "==", ctx.uid)
        .where("month", "==", p.month)
        .where("year", "==", p.year)
        .get();
    const rows = snap.docs.map(d => {
        const e = d.data();
        return {
            guidId: d.id,
            categoryGuidId: String(e.categoryGuidId ?? ""),
            comment: String(e.comment ?? ""),
            expenseValue: Number(e.expenseValue) || 0,
            recordDate: String(e.recordDate ?? ""),
            month: String(e.month ?? ""),
            year: Number(e.year),
        };
    });
    // Newest first, same as the Expense Report page
    return rows.sort((a, b) => new Date(b.recordDate).getTime() - new Date(a.recordDate).getTime());
}

/** Same lookup as ForecastPage: by login email first, then by shareToken. */
async function readUserRecord(ctx: UserContext) {
    const users = db().collection("user");
    let snap = ctx.email
        ? await users.where("email", "==", ctx.email.toLowerCase()).limit(1).get()
        : null;
    if (!snap || snap.empty) {
        snap = await users.where("shareToken", "==", ctx.uid).limit(1).get();
    }
    return snap.empty ? null : snap.docs[0].data();
}

const toIsoDate = (recordDate: string) => {
    const d = new Date(recordDate);
    return isNaN(d.getTime()) ? recordDate : d.toISOString();
};

// ---------- what the tools return ----------

export async function getProfile(ctx: UserContext) {
    const u = await readUserRecord(ctx);
    if (!u) return { found: false };
    return {
        found: true,
        name: u.name,
        surname: u.surname,
        monthlyBudget: Number(u.budget) || 0,
        currency: "ZAR",
    };
}

export async function listCategories(ctx: UserContext) {
    const cats = await readCategories(ctx, false);
    cats.sort((a, b) => Number(b.isFavourite) - Number(a.isFavourite) || a.categoryName.localeCompare(b.categoryName));
    return {
        currency: "ZAR",
        categories: cats.map(c => ({ name: c.categoryName, monthlyBudget: c.budget, favourite: c.isFavourite })),
        totalCategoryBudgets: round2(cats.reduce((s, c) => s + c.budget, 0)),
    };
}

/** Budget vs spent per category for one month, plus the Forecast page totals. */
export async function getMonthSummary(ctx: UserContext, p: Period) {
    const [allCats, expenses, user] = await Promise.all([
        readCategories(ctx, true), readExpenses(ctx, p), readUserRecord(ctx),
    ]);

    const spentByCategory = new Map<string, { spent: number; count: number }>();
    for (const e of expenses) {
        const cur = spentByCategory.get(e.categoryGuidId) ?? { spent: 0, count: 0 };
        spentByCategory.set(e.categoryGuidId, { spent: cur.spent + e.expenseValue, count: cur.count + 1 });
    }

    // Active categories always show; deleted ones only if they have spending this month
    const lines = allCats
        .filter(c => !c.isDeleted || spentByCategory.has(c.guidId))
        .map(c => {
            const s = spentByCategory.get(c.guidId) ?? { spent: 0, count: 0 };
            const budget = c.isDeleted ? 0 : c.budget;
            return {
                category: c.categoryName + (c.isDeleted ? " (deleted)" : ""),
                budget,
                spent: round2(s.spent),
                remaining: round2(budget - s.spent),
                transactions: s.count,
                percentUsed: budget > 0 ? Math.round((s.spent / budget) * 100) : null,
            };
        })
        .sort((a, b) => b.spent - a.spent);

    const knownIds = new Set(allCats.map(c => c.guidId));
    const unknownSpent = expenses.filter(e => !knownIds.has(e.categoryGuidId)).reduce((s, e) => s + e.expenseValue, 0);
    if (unknownSpent !== 0) {
        lines.push({ category: "Unknown category", budget: 0, spent: round2(unknownSpent), remaining: round2(-unknownSpent), transactions: 0, percentUsed: null });
    }

    const monthlyBudget = Number(user?.budget) || 0;
    const totalSpent = expenses.reduce((s, e) => s + e.expenseValue, 0);
    // As on the Forecast page: overspent categories have nothing left, so only positive remainders count
    const stillPlanned = lines.reduce((s, l) => s + Math.max(l.remaining, 0), 0);

    return {
        period: `${p.month} ${p.year}`,
        currency: "ZAR",
        monthlyBudget,
        totalSpent: round2(totalSpent),
        leftNow: round2(monthlyBudget - totalSpent),
        remainingInCategoryBudgets: round2(stillPlanned),
        forecastLeft: round2(monthlyBudget - totalSpent - stillPlanned),
        overspentCategories: lines.filter(l => l.remaining < 0 && l.budget > 0).map(l => l.category),
        categories: lines,
    };
}

export async function listExpenses(ctx: UserContext, p: Period, categoryName?: string, limit = 100) {
    const [allCats, expenses] = await Promise.all([readCategories(ctx, true), readExpenses(ctx, p)]);
    const names = new Map(allCats.map(c => [c.guidId, c.categoryName]));

    let rows = expenses.map(e => ({
        date: toIsoDate(e.recordDate),
        category: names.get(e.categoryGuidId) ?? "Unknown category",
        amount: e.expenseValue,
        comment: e.comment || undefined,
    }));
    if (categoryName) {
        const wanted = categoryName.trim().toLowerCase();
        rows = rows.filter(r => r.category.toLowerCase().includes(wanted));
    }

    return {
        period: `${p.month} ${p.year}`,
        currency: "ZAR",
        filter: categoryName ?? null,
        count: rows.length,
        total: round2(rows.reduce((s, r) => s + r.amount, 0)),
        truncated: rows.length > limit,
        expenses: rows.slice(0, limit),
    };
}

/** Spend per category across consecutive months ending at `end`. */
export async function compareMonths(ctx: UserContext, end: Period, count: number) {
    const periods = Array.from({ length: count }, (_, i) => shiftPeriod(end, count - 1 - i));
    const [allCats, perMonth] = await Promise.all([
        readCategories(ctx, true),
        Promise.all(periods.map(p => readExpenses(ctx, p))),
    ]);
    const names = new Map(allCats.map(c => [c.guidId, c.categoryName]));
    const labels = periods.map(p => `${p.month.slice(0, 3)} ${p.year}`);

    const byCategory = new Map<string, number[]>();
    perMonth.forEach((expenses, i) => {
        for (const e of expenses) {
            const name = names.get(e.categoryGuidId) ?? "Unknown category";
            const row = byCategory.get(name) ?? new Array(count).fill(0);
            row[i] += e.expenseValue;
            byCategory.set(name, row);
        }
    });

    const categories = [...byCategory.entries()]
        .map(([category, values]) => {
            const r = values.map(round2);
            return { category, spentPerMonth: Object.fromEntries(labels.map((l, i) => [l, r[i]])), average: round2(r.reduce((s, v) => s + v, 0) / count) };
        })
        .sort((a, b) => b.average - a.average);

    return {
        currency: "ZAR",
        months: labels,
        totalPerMonth: Object.fromEntries(labels.map((l, i) => [l, round2(perMonth[i].reduce((s, e) => s + e.expenseValue, 0))])),
        categories,
    };
}
