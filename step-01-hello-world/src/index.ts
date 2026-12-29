import { createMcpHandler } from "agents/mcp/server";
import { z } from "zod";

/**
 * Tool: greet — returns a friendly greeting
 * Takes a required `name` string and returns a greeting.
 */
const greet = createMcpHandler(
  {
    name: "greet",
    description: "Return a friendly greeting to the given name.",
    inputSchema: {
      name: z.string().min(1).describe("The name of the person to greet."),
    },
    annotations: {
      readOnlyHint: true,
      openWorldHint: false,
    },
  },
  async ({ name }) => {
    return {
      content: [
        {
          type: "text",
          text: `Hello, ${name}! Welcome to Stockroom's sales assistant.`,
        },
      ],
    };
  }
);

/**
 * Tool: get_time — returns current time in an optional timezone
 * Takes an optional IANA `timezone` string and returns the current time.
 */
const getTime = createMcpHandler(
  {
    name: "get_time",
    description:
      "Return the current date and time, optionally in a specific IANA timezone.",
    inputSchema: {
      timezone: z
        .string()
        .optional()
        .describe(
          "IANA timezone string such as 'UTC', 'America/New_York', or 'Asia/Karachi'. Defaults to UTC."
        ),
    },
    annotations: {
      readOnlyHint: true,
      openWorldHint: false,
    },
  },
  async ({ timezone }) => {
    const tz = timezone || "UTC";
    try {
      const now = new Date();
      const formatted = new Intl.DateTimeFormat("en-US", {
        timeZone: tz,
        hour: "numeric",
        minute: "numeric",
        second: "numeric",
        hour12: true,
        timeZoneName: "short",
      }).format(now);

      return {
        content: [
          {
            type: "text",
            text: `The current time in ${tz} is ${formatted}.`,
          },
        ],
      };
    } catch (err) {
      return {
        isError: true,
        content: [
          {
            type: "text",
            text: `Invalid timezone '${tz}'. Please use a valid IANA timezone (e.g., 'UTC', 'America/New_York').`,
          },
        ],
      };
    }
  }
);

/**
 * MCP handler created once at module level (stateless factory pattern).
 * A fresh MCP server with registered tools is built per request.
 */
export const { fetch: mcpFetch } = createMcpHandler({
  servers: [
    {
      name: "learn-mcp-step-01",
      url: "https://learn-mcp-step-01.<account>.workers.dev",
    },
  ],
  tools: [greet, getTime],
});