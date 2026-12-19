import test from "node:test";

// The published SDK floor supports ordinary deliveries. The pinned SDK lane
// requires this entry point before invoking the conversation suite.
export const conversationTest = await import("@inkbox/sdk/conversation").then(
  () => test,
  (error) => {
    if (error.code === "ERR_PACKAGE_PATH_NOT_EXPORTED" && !process.env.INKBOX_REQUIRE_CONVERSATION)
      return test.skip;
    throw error;
  },
);
