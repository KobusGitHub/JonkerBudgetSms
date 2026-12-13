import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import {
    MONTHS, UserContext, compareMonths, getMonthSummary, getProfile,
    listCategories, listExpenses, resolvePeriod,
} from "./budget.js";

/**
 * Builds the MCP server for ONE signed-in user.
 *
 * `ctx` (the user's uid) is fixed when the server is built, from the verified
 * login. No tool has a "user" argument, so Claude cannot ask for someone else's data.
 *
 * Tips for tools Claude uses well:
 *   - Descriptions say WHEN to use the tool, not just what it does.
 *   - Optional arguments get sensible defaults (current month), so simple
 *     questions need no back-and-forth.
 *   - Results are compact JSON with clear field names. Claude reads them to write its answer.
 */
export function buildMcpServer(ctx: UserContext): McpServer {
    const server = new McpServer(
        { name: "jonkerbudget", version: "0.2.0" },
        {
            // Sent to Claude during `initialize`: general guidance for using these tools.
            instructions:
                "Personal monthly budget data (South African Rand, ZAR). Budgets are per calendar month; " +
                "months are full English names (e.g. 'December'). Positive amounts are spending, negative " +
                "amounts are refunds. When the user doesn't name a month, tools default to the current month.",
        }
    );

    // Reused argument definitions
    const year = z.number().int().min(2000).max(2100).optional()
        .describe("Budget year, e.g. 2026. Defaults to the current year.");
    const month = z.enum(MONTHS).optional()
        .describe("Budget month as a full English name, e.g. 'December'. Defaults to the current month.");

    // Helper: every tool returns its result as one JSON text block.
    const json = (data: unknown) => ({
        content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }],
    });

    server.registerTool(
        "get_month_summary",
        {
            title: "Month budget summary",
            description:
                "Budget vs actual spending for one month: total budget, total spent, money left, forecast, " +
                "and for every category its budget, spent, remaining and % used. Use this first for questions " +
                "like 'how am I doing this month', 'what's left', 'where did I overspend'.",
            inputSchema: { year, month },
            annotations: { readOnlyHint: true },
        },
        async (args) => json(await getMonthSummary(ctx, resolvePeriod(args.year, args.month)))
    );

    server.registerTool(
        "list_expenses",
        {
            title: "List expenses",
            description:
                "Individual expense transactions for one month (newest first) with date, category, amount and " +
                "comment. Optionally filter by category name (partial, case-insensitive match). Use for " +
                "'what did I spend on X', 'show my transactions', or to find a specific purchase.",
            inputSchema: {
                year,
                month,
                categoryName: z.string().optional().describe("Only expenses whose category name contains this text"),
                limit: z.number().int().min(1).max(500).optional().describe("Max rows to return (default 100)"),
            },
            annotations: { readOnlyHint: true },
        },
        async (args) => json(await listExpenses(ctx, resolvePeriod(args.year, args.month), args.categoryName, args.limit))
    );

    server.registerTool(
        "compare_months",
        {
            title: "Compare months",
            description:
                "Spending per category across several consecutive months ending at the given month, with " +
                "monthly totals and averages. Use for trends: 'am I spending more on groceries lately', " +
                "'compare this month to last month', 'average monthly spend'.",
            inputSchema: {
                endYear: year,
                endMonth: month,
                count: z.number().int().min(2).max(12).default(3).describe("How many months to include (2-12, default 3)"),
            },
            annotations: { readOnlyHint: true },
        },
        async (args) => json(await compareMonths(ctx, resolvePeriod(args.endYear, args.endMonth), args.count))
    );

    server.registerTool(
        "list_categories",
        {
            title: "List categories",
            description: "All active budget categories with their monthly budget amount and whether they are a favourite.",
            inputSchema: {},
            annotations: { readOnlyHint: true },
        },
        async () => json(await listCategories(ctx))
    );

    server.registerTool(
        "get_profile",
        {
            title: "Get profile",
            description: "The user's name and overall monthly budget amount.",
            inputSchema: {},
            annotations: { readOnlyHint: true },
        },
        async () => json(await getProfile(ctx))
    );

    return server;
}
