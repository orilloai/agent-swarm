-- The image a runtime was started from, so the supervisor replaces an idle runtime once its
-- pool moves to another image. NULL for runtimes started before this, which are left as they are.
ALTER TABLE "runtime_instances" ADD COLUMN "image" text;
