import ExpoModulesCore

public class MapServerModule: Module {
  private let server = KilometrTileServer()

  public func definition() -> ModuleDefinition {
    Name("KilometrMapServer")
    AsyncFunction("start") { (promise: Promise) in
      self.server.start { promise.resolve($0) }
    }
    AsyncFunction("stop") { (promise: Promise) in
      self.server.stop { promise.resolve(nil) }
    }
    OnDestroy {
      self.server.stop()
    }
  }
}
