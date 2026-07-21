import SwiftUI

// This Demo only displays the animation effect produced by the following short modifier block:
// .scaleEffect(hasArrived ? 1 : 0.9, anchor: .bottomTrailing)
// .offset(y: hasArrived ? 0 : 14)
// .opacity(hasArrived ? 1 : 0.72)

struct AnimationDemoView: View {
    @State private var hasArrived = false
    
    // Auxiliary label: explains the current animation state
    private var animationStatus: String {
        hasArrived ? "Arrived (Target State)" : "Not Arrived (Initial State)"
    }

    var body: some View {
        VStack(spacing: 50) {
            Text("Micro-animation Demonstration")
                .font(.headline)
                .foregroundColor(.secondary)
            
        // Chat bubble container for demonstration
            VStack(alignment: .trailing, spacing: 20) {
            // Mock chat bubble
            Text("🌱 Hi! The light is great today, and the soil moisture is perfect too.")
                    .font(.body)
                    .foregroundColor(.white)
                    .padding(.horizontal, 16)
                    .padding(.vertical, 12)
                    .background(
                        RoundedRectangle(cornerRadius: 18)
                            .fill(Color.green.gradient)
                    )
            // ================== Core Animation Code ==================
                    .scaleEffect(hasArrived ? 1 : 0.9, anchor: .bottomTrailing)
                    .offset(y: hasArrived ? 0 : 14)
                    .opacity(hasArrived ? 1 : 0.72)
                    .onAppear {
                        triggerAnimation()
                    }
                    // ================================================
                
            // Animation state text display
            Text("Current State: \(animationStatus)")
                    .font(.caption)
                    .foregroundColor(.secondary)
            }
            .frame(height: 120)
            
            // Control panel: replay animation
            Button(action: replayAnimation) {
                Label("Replay Animation", systemImage: "play.circle.fill")
                    .font(.headline)
                    .foregroundColor(.white)
                    .padding()
                    .frame(maxWidth: .infinity)
                    .background(Color.blue)
                    .cornerRadius(12)
            }
            .padding(.horizontal, 40)
        }
        .padding()
    }
    
            // Trigger animation
    private func triggerAnimation() {
        withAnimation(.timingCurve(0.23, 1.0, 0.32, 1.0, duration: 0.3)) {
            hasArrived = true
        }
    }
    
        // Reset and replay
    private func replayAnimation() {
        // First reset to initial state without animation
        var transaction = Transaction(animation: nil)
        transaction.disablesAnimations = true
        withTransaction(transaction) {
            hasArrived = false
        }
        
        // Trigger transition animation in the next render frame so the complete scale and float-up process can be seen clearly
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.05) {
            triggerAnimation()
        }
    }
}

#Preview {
    AnimationDemoView()
}
