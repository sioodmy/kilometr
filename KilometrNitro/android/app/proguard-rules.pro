# ONNX Runtime JNI wyszukuje klasy ai.onnxruntime.* po pełnych nazwach przez FindClass.
-keep class ai.onnxruntime.** { *; }
-dontwarn ai.onnxruntime.**

# Natywne mostki JNI ładowane z libkilometr_raptor.so.
-keep class com.margelo.nitro.app.wilgatts.WilgaNativeBridge { *; }
-keep class app.kilometr.raptor.KilometrRaptorBridge { *; }
