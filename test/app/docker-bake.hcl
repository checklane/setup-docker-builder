variable "RUN" {}
group "default" {
  targets = ["one", "two"]
}
target "one" {
  context = "test/app"
  args    = { RUN = RUN }
  tags    = ["one:e2e"]
  output  = ["type=docker"]
}
target "two" {
  inherits = ["one"]
  tags     = ["two:e2e"]
}
